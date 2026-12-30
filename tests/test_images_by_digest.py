from unittest import mock
from contextlib import redirect_stderr, redirect_stdout
import subprocess
import os
import copy
import importlib.util
import io
import gzip
import json
from pathlib import Path
import re
import runpy
import select
import shlex
import signal
import stat
import sys
import tarfile
import tempfile
from threading import Event, Thread, current_thread
import traceback
import textwrap
import tomllib
import unittest
from unittest.mock import patch
import urllib.error
from urllib.parse import parse_qs, urlsplit
import zipfile

ROOT = Path(__file__).resolve().parents[1]
RELEASE = ROOT / "scripts/release"
APK_RETRY_HELPER = "infra/docker/full/keycloak/apk-add-with-retry.sh"
with patch.object(sys, "path", [str(RELEASE), *sys.path]):
    spec = importlib.util.spec_from_file_location("images", RELEASE / "images-by-digest.py")
    images = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(images)
    alias_spec = importlib.util.spec_from_file_location("aliases", RELEASE / "advance-main-image-aliases.py")
    aliases = importlib.util.module_from_spec(alias_spec)
    alias_spec.loader.exec_module(aliases)
    mirror_spec = importlib.util.spec_from_file_location("mirrors", RELEASE / "installer-mirror-images.py")
    mirrors = importlib.util.module_from_spec(mirror_spec)
    mirror_spec.loader.exec_module(mirrors)

registry_retry = sys.modules["image_registry_retry"]


def mock_cosign_start(start):
    return patch.object(registry_retry.CosignProcess, "start",
                        side_effect=lambda args, output: start(args, output, output))


def mirror_response(status=200, body=b"", **headers):
    response = io.BytesIO(body)
    response.status = status
    response.headers = headers
    return response


def mirror_failure(request, status, **headers):
    # These strings represent credentials and URLs that a registry can put in errors.
    return urllib.error.HTTPError(
        request.full_url + "?fixture-upload-secret",
        status, "fixture-token-secret", headers, io.BytesIO(b"fixture-job-secret"),
    )


def mirror_manifest(layers=(), *, media_type=mirrors.IMAGE_TYPES[0]):
    config = b'{"test": "config"}'
    first = images.sha256(config)
    blobs = {first: config, **{images.sha256(layer): layer for layer in layers}}
    record = {
        "schemaVersion": 2, "mediaType": media_type, "config": {"digest": first},
        "layers": [{"digest": images.sha256(layer)} for layer in layers],
    }
    return (json.dumps(record, indent=2) + "\n").encode(), blobs


def alias_environment(directory, commit, *, attempt=2):
    path = Path(directory) / "workflow-event.json"
    event = {"action": "completed", "workflow_run": {"path": ".github/workflows/ci.yml",
             "head_repository": {"full_name": images.REPOSITORY}, "event": "push",
             "head_branch": "main", "head_sha": commit, "conclusion": "success", "id": 123,
             "run_attempt": attempt}}
    images.write(path, event)
    return {"GITHUB_EVENT_NAME": "workflow_run", "GITHUB_REF": "refs/heads/main",
            "GITHUB_REPOSITORY": images.REPOSITORY, "GITHUB_SHA": "d" * 40,
            "GITHUB_EVENT_PATH": str(path), "GITHUB_STEP_SUMMARY": str(Path(directory) / "summary.md"),
            "GITHUB_OUTPUT": str(Path(directory) / "output")}


def alias_manifest(commit, tree, catalog, *, digest=None, pending=()):
    digest = digest or images.sha256(b"manifest")
    receipts = []
    for entry in catalog:
        image = entry["image"]
        row = {"image": image, "commit": commit, "tree": tree, "platform": "linux/amd64"}
        if image in pending:
            row["status"] = "pending add-on source"
        else:
            row.update(status="published", verified=True, digest=digest, configDigest=images.sha256(b"config"),
                       pullReference=f"ghcr.io/wasalx/{image}@{digest}", workflow=images.MAIN_PUBLISHER,
                       workflowSha=commit, runId="123", runAttempt="1")
        receipts.append(row)
    return images.assemble(receipts, rows=catalog)


def write_alias_manifest(path, manifest, *, attempt="2", **binding):
    raw = (json.dumps(manifest, indent=2) + "\n").encode()
    path.write_bytes(raw)
    images.write(path.with_name("images-manifest-attempt.json"),
                 {"runId": "123", "runAttempt": attempt, "manifestSha256": images.sha256(raw), **binding})


def receipt_zip(member, contents=b"{}", *, mode=0, compression=zipfile.ZIP_STORED):
    output = io.BytesIO()
    info = zipfile.ZipInfo(member)
    info.external_attr = mode << 16
    with zipfile.ZipFile(output, "w") as bundle:
        bundle.writestr(info, contents, compress_type=compression)
    return output.getvalue()


def receipt_metadata(image, artifact_id, payload):
    return {"name": f"image-published-{image}", "id": artifact_id, "expired": False,
            "digest": images.sha256(payload), "size_in_bytes": len(payload)}


STAMP = r"[0-9]{4}-[0-9]{2}-[0-9]{2}T[0-9]{2}(?::[0-9]{2}){2}\.[0-9]{3}Z"
# A Go client prints every goroutine on SIGQUIT. The x509 frame must not read as a terminal error.
GOROUTINE_DUMP = (b"SIGQUIT: quit\n\ngoroutine 1 [select]:\n"
                  b"crypto/x509.(*Certificate).Verify(...)\nnet/http.(*persistConn).roundTrip(...)\n")


class FakeCosign:
    """Process stand-in on a controlled clock: print lines, then exit or hang until the deadline."""

    def __init__(self, args, output, *, advance, lines=(), returncode=0, exit_after=0,
                 quit_exits=False, exit_during_signal=None, exit_during_kill=False, reap_delay=0, exec_delay=0,
                 bundle=b"synthetic bundle"):
        if "--bundle" in args and bundle is not None:
            Path(args[args.index("--bundle") + 1]).write_bytes(bundle)
        self.args, self.output, self.advance = args, output, advance
        self.elapsed = 0
        self.exit_after, self.exit_code = exit_after, returncode
        self.returncode = None
        self.quit_exits = quit_exits
        self.exit_during_signal = exit_during_signal
        self.exit_during_kill = exit_during_kill
        self.reap_delay = reap_delay
        self.exec_delay = exec_delay
        self.events = []
        self.write("".join(lines).encode())

    def write(self, data):
        self.output.write(data)
        self.output.flush()

    def wait_for_exec(self, deadline):
        if self.exec_delay:
            self.advance(self.exec_delay)
            self.exec_delay = 0
        return True

    def close(self):
        pass

    def wait(self, timeout=None):
        self.events.append(("wait", timeout))
        if self.poll() is not None:
            return self.returncode
        if self.exit_after is not None:
            remaining = self.exit_after - self.elapsed
            if timeout is None or remaining < timeout:
                self.advance(remaining)
                self.elapsed = self.exit_after
                return self.poll()
        # At equality, wait times out just before the child exits. The next poll sees its status.
        self.advance(timeout)
        self.elapsed += timeout
        raise subprocess.TimeoutExpired(self.args, timeout)

    def poll(self):
        if self.exit_after is not None and self.elapsed >= self.exit_after:
            self.returncode = self.exit_code
        return self.returncode

    def send_signal(self, number):
        if number == signal.SIGKILL:
            return self.kill()
        if self.poll() is not None:
            return
        if self.exit_during_signal is not None:
            # Exit between the internal poll and signal delivery.
            self.write(self.exit_during_signal)
            self.exit_after = self.elapsed
            return
        self.events.append(("signal", number, self.elapsed))
        self.write(GOROUTINE_DUMP)
        if self.quit_exits:
            self.exit_after, self.exit_code = self.elapsed, 2
        return True

    def kill(self):
        if self.poll() is None:
            self.events.append(("kill", self.elapsed))
            if self.exit_during_kill:
                self.exit_after = self.elapsed
            else:
                self.exit_after, self.exit_code = self.elapsed + self.reap_delay, -signal.SIGKILL
            return True
        return False


class Tier3PromotionTests(unittest.TestCase):
    commit = "a" * 40
    repo = "WasalX/wasalx-platform"
    addon_pin = json.loads((ROOT / "zammad-addon.json").read_text(encoding="utf-8"))
    addon_repo = addon_pin["repository"]
    pinned = addon_pin["commit"]
    paginated = "--paginate --slurp "
    compare = f"repos/{repo}/compare/{commit}...main --jq .status"
    alerts = f"{paginated}repos/{repo}/code-scanning/alerts?state=open&per_page=100"
    jobs = f"{paginated}repos/{repo}/actions/runs/42/attempts/3/jobs?per_page=30"
    addon_jobs = f"{paginated}repos/{addon_repo}/actions/runs/17/attempts/2/jobs?per_page=30"

    def runs(self, event):
        return (
            f"{self.paginated}repos/{self.repo}/actions/workflows/ci.yml/runs"
            f"?branch=main&head_sha={self.commit}&event={event}&status=success&per_page=100"
        )

    def addon_runs(self, event):
        return (
            f"{self.paginated}repos/{self.addon_repo}/actions/workflows/ci.yml/runs"
            f"?branch=main&event={event}&status=success&per_page=100"
        )

    def addon_exact_runs(self, event):
        return (
            f"{self.paginated}repos/{self.addon_repo}/actions/workflows/ci.yml/runs"
            f"?branch=main&head_sha={self.pinned}&event={event}&status=success&per_page=100"
        )

    def addon_compare(self, base, head):
        return f"repos/{self.addon_repo}/compare/{base}...{head}?per_page=1"

    def run_gate(self, function, replies, *args, pin=None):
        with tempfile.TemporaryDirectory() as directory:
            fixture = Path(directory)
            if pin is not None:
                path = fixture / "zammad-addon.json"
                path.write_text(json.dumps(pin), encoding="utf-8")
                args = (str(path),)
            gh = fixture / "gh"
            gh.write_text(
                textwrap.dedent("""\
                #!/usr/bin/env python3
                import json
                import sys
                from pathlib import Path

                fixture = Path(__file__).parent
                args = sys.argv[1:]
                if args[0] != "api":
                    raise SystemExit(90)
                route = " ".join(args[1:])
                log = fixture / "calls"
                calls = log.read_text().splitlines() if log.exists() else []
                with log.open("a") as stream:
                    stream.write(route + "\\n")
                responses = json.loads((fixture / "responses.json").read_text())[route]
                code, output, diagnostic = responses[calls.count(route)]
                print(output)
                print(diagnostic, file=sys.stderr)
                raise SystemExit(code)
                """),
                encoding="utf-8",
            )
            gh.chmod(0o700)
            (fixture / "responses.json").write_text(
                json.dumps(replies), encoding="utf-8"
            )
            result = subprocess.run(
                [
                    "bash",
                    "-euo",
                    "pipefail",
                    "-c",
                    'source scripts/release/image-manifest.sh; sleep() { return 0; }; "$@"',
                    "gate",
                    function,
                    *args,
                ],
                cwd=ROOT,
                env=os.environ
                | {
                    "PATH": f"{fixture}{os.pathsep}{os.environ['PATH']}",
                    "GITHUB_REPOSITORY": self.repo,
                },
                capture_output=True,
                text=True,
                timeout=10,
            )
            calls = fixture / "calls"
            return result, calls.read_text().splitlines() if calls.exists() else []

    @staticmethod
    def reply(value):
        return [(0, json.dumps(value), "")]

    @staticmethod
    def alert(number, security, severity):
        return {
            "number": number,
            "rule": {
                "id": "fixture-rule",
                "security_severity_level": security,
                "severity": severity,
            },
            "most_recent_instance": {"message": {"text": "private fixture snippet"}},
        }

    def test_code_scanning_checks_every_page_and_logs_only_alert_metadata(self):
        nonblocking = [self.alert(1, "Low", "warning"), self.alert(2, "medium", "note")]
        for security, severity in (
            (None, None),
            ("HIGH", "warning"),
            ("critical", "note"),
            ("low", "ERROR"),
        ):
            with self.subTest(security=security, severity=severity):
                blocking = [self.alert(3, security, severity)] if severity else []
                result, calls = self.run_gate(
                    "require_clean_code_scanning",
                    {self.alerts: self.reply([nonblocking, blocking])},
                )
                self.assertEqual(result.returncode, int(bool(blocking)), result.stderr)
                self.assertEqual(calls, [self.alerts])
                output = result.stdout + result.stderr
                self.assertNotIn("private fixture snippet", output)
                if blocking:
                    self.assertIn("fixture-rule", output)
                    self.assertIn("1 open blocking code-scanning alert", output)

    def test_code_scanning_retries_only_transient_errors_and_fails_closed(self):
        server = (1, "partial response", "gh: server error (HTTP 503)")
        network = (1, "", 'Get "https://example.invalid/private": unexpected EOF')
        for responses, status, attempts in (
            (self.reply([[]]), 0, 1),
            ([server, network, *self.reply([[]])], 0, 3),
            ([(124, "", ""), *self.reply([[]])], 0, 2),
            ([server, server, server], 1, 3),
            ([(1, "", "gh: private body (HTTP 403)")], 1, 1),
            ([(1, "", "gh: private body (HTTP 429)")], 1, 1),
            ([(0, "[[]] broken", "")], 1, 1),
            (self.reply([]), 1, 1),
            (self.reply([[{"rule": "invalid"}]]), 1, 1),
        ):
            with self.subTest(responses=responses):
                result, calls = self.run_gate(
                    "require_clean_code_scanning", {self.alerts: responses}
                )
                self.assertEqual(result.returncode, status, result.stderr)
                self.assertEqual(calls, [self.alerts] * attempts)
                self.assertNotIn("private", result.stdout + result.stderr)
                self.assertNotIn("partial response", result.stdout + result.stderr)

    @staticmethod
    def workflow_run(repo, event, commit, run, attempt):
        return {
            "head_sha": commit,
            "head_branch": "main",
            "event": event,
            "path": ".github/workflows/ci.yml",
            "head_repository": {"full_name": repo},
            "id": run,
            "run_attempt": attempt,
            "status": "completed",
            "conclusion": "success",
        }

    @staticmethod
    def gate_jobs(commit):
        return [
            {
                "name": name,
                "head_sha": commit,
                "status": "completed",
                "conclusion": "success",
            }
            for name in ("ci-gate", "code-scanning-gate")
        ]

    def addon_qualification_fixture(self, event="schedule", *, sha=None, jobs=None):
        sha = self.pinned if sha is None else sha
        run = self.workflow_run(self.addon_repo, event, sha, 17, 2)
        jobs = self.gate_jobs(sha) if jobs is None else jobs
        return {
            **{
                self.addon_exact_runs(kind): self.reply(
                    [{"workflow_runs": [], "total_count": 0}]
                )
                for kind in ("schedule", "workflow_dispatch")
            },
            **{
                self.addon_runs(kind): self.reply(
                    [{"workflow_runs": [run] if kind == event else [], "total_count": int(kind == event)}]
                )
                for kind in ("schedule", "workflow_dispatch")
            },
            self.addon_compare(self.pinned, sha): self.reply(
                {"status": "identical" if sha == self.pinned else "ahead"}
            ),
            self.addon_compare(sha, "main"): self.reply({"status": "ahead"}),
            self.addon_jobs: self.reply([{"jobs": jobs, "total_count": len(jobs)}]),
        }

    def qualification_fixture(self, event, *, run_fields=None, jobs=None):
        run = self.workflow_run(self.repo, event, self.commit, 42, 3) | (run_fields or {})
        jobs = self.gate_jobs(self.commit) if jobs is None else jobs
        pages = [{"jobs": jobs, "total_count": len(jobs)}]
        return {
            self.compare: [(0, "ahead", "")],
            **{
                self.runs(kind): self.reply(
                    [
                        {
                            "workflow_runs": [run] if kind == event else [],
                            "total_count": int(kind == event),
                        }
                    ]
                )
                for kind in ("schedule", "workflow_dispatch")
            },
            self.jobs: self.reply(pages),
            self.alerts: self.reply([[]]),
            **self.addon_qualification_fixture(),
        }

    def test_tier3_accepts_green_schedule_or_dispatch_and_rechecks_current_alerts(self):
        for event in ("schedule", "workflow_dispatch"):
            with self.subTest(event=event):
                replies = self.qualification_fixture(event)
                result, calls = self.run_gate("require_tier3_lkgr", replies, self.commit)
                self.assertEqual(result.returncode, 0, result.stderr)
                runs = [self.runs("schedule")]
                if event == "workflow_dispatch":
                    runs.append(self.runs(event))
                platform_calls = [self.compare, *runs, self.jobs, self.alerts]
                self.assertEqual(calls, [*platform_calls, *self.addon_qualification_fixture()])
                replies[self.alerts] = self.reply([[self.alert(1, "high", "warning")]])
                result, calls = self.run_gate("require_tier3_lkgr", replies, self.commit)
                self.assertEqual(result.returncode, 1, result.stderr)
                self.assertEqual(calls, platform_calls)

    def test_tier3_requires_complete_attempt_job_pages(self):
        baseline = self.qualification_fixture("schedule")
        [ci_gate, scanning_gate] = json.loads(baseline[self.jobs][0][1])[0]["jobs"]
        unrelated = [{"name": f"suite-{index}"} for index in range(75)]
        pages = [
            {"jobs": [*unrelated[:29], ci_gate], "total_count": 77},
            {"jobs": unrelated[29:59], "total_count": 77},
            {"jobs": [*unrelated[59:], scanning_gate], "total_count": 77},
        ]
        cases = {
            "all three pages": (pages, 0),
            "truncated pages": (pages[:2], 1),
            "mismatched total count": ([*pages[:2], {**pages[2], "total_count": 76}], 1),
        }
        for name, (page_set, expected) in cases.items():
            with self.subTest(name=name):
                replies = copy.deepcopy(baseline)
                replies[self.jobs] = self.reply(page_set)
                result, calls = self.run_gate("require_tier3_lkgr", replies, self.commit)
                self.assertEqual(result.returncode, expected, result.stderr)
                self.assertEqual(self.alerts in calls, expected == 0)
                self.assertEqual(calls.count(self.jobs), 1)

    def test_tier3_retries_transient_run_and_job_lookups(self):
        replies = self.qualification_fixture("schedule")
        runs = self.runs("schedule")
        replies[runs][:0] = [
            (1, "", "gh: server error (HTTP 503)"),
            (1, "", 'Get "https://example.invalid/private": unexpected EOF'),
        ]
        replies[self.jobs][:0] = [(124, "", "")]
        result, calls = self.run_gate("require_tier3_lkgr", replies, self.commit)
        self.assertEqual(result.returncode, 0, result.stderr)
        self.assertEqual(
            calls,
            [
                self.compare, runs, runs, runs, self.jobs, self.jobs, self.alerts,
                *self.addon_qualification_fixture(),
            ],
        )
        self.assertNotIn("private", result.stdout + result.stderr)

    def test_tier3_fails_closed_without_retrying_http_4xx_or_invalid_json(self):
        for endpoint, failure in (
            (self.runs("schedule"), (1, "", "gh: private timed out (HTTP 403)")),
            (self.jobs, (1, "", "gh: private response (HTTP 429)")),
            (self.jobs, (0, "invalid private JSON", "")),
        ):
            with self.subTest(endpoint=endpoint, failure=failure):
                replies = self.qualification_fixture("schedule")
                replies[endpoint].insert(0, failure)
                result, calls = self.run_gate("require_tier3_lkgr", replies, self.commit)
                self.assertEqual(result.returncode, 1, result.stderr)
                self.assertEqual(calls.count(endpoint), 1)
                self.assertNotIn(self.alerts, calls)
                self.assertNotIn("private", result.stdout + result.stderr)

    def test_tier3_rejects_push_only_wrong_sha_maintenance_and_api_errors(self):
        skipped = {
            "name": "ci-gate",
            "head_sha": self.commit,
            "status": "completed",
            "conclusion": "skipped",
        }
        green = {
            "name": "code-scanning-gate",
            "head_sha": self.commit,
            "status": "completed",
            "conclusion": "success",
        }
        for replies in (
            self.qualification_fixture("push"),
            self.qualification_fixture("schedule", run_fields={"head_sha": "b" * 40}),
            self.qualification_fixture("workflow_dispatch", jobs=[skipped, green]),
            self.qualification_fixture("workflow_dispatch", jobs=[green]),
            self.qualification_fixture(
                "workflow_dispatch",
                jobs=[
                    skipped | {"conclusion": "success"},
                    green | {"head_sha": "b" * 40},
                ],
            ),
            self.qualification_fixture("schedule")
            | {self.jobs: [(1, "", "gh: HTTP 503")] * 3},
            self.qualification_fixture("schedule")
            | {self.runs("schedule"): self.reply([{}])},
            self.qualification_fixture("schedule")
            | {self.compare: [(0, "diverged", "")]},
        ):
            with self.subTest(replies=replies):
                result, calls = self.run_gate("require_tier3_lkgr", replies, self.commit)
                self.assertEqual(result.returncode, 1, result.stderr)
                self.assertNotIn(self.alerts, calls)

    def test_addon_accepts_pinned_or_descendant_green_attempt_via_single_page(self):
        for event, sha, main_status in (
            ("schedule", self.pinned, "identical"),
            ("workflow_dispatch", self.commit, "ahead"),
        ):
            with self.subTest(event=event):
                replies = self.addon_qualification_fixture(event, sha=sha)
                replies[self.addon_compare(sha, "main")] = self.reply({"status": main_status})
                result, calls = self.run_gate("require_addon_tier3_lkgr", replies)
                self.assertEqual(result.returncode, 0, result.stderr)
                self.assertEqual(calls, list(replies))
                self.assertIn(f"at {sha} in run 17 (attempt 2)", result.stdout)

    def test_addon_rejects_behind_diverged_off_main_and_missing_gate(self):
        pin_compare = self.addon_compare(self.pinned, self.commit)
        main_compare = self.addon_compare(self.commit, "main")
        for endpoint in (pin_compare, main_compare):
            for status in ("behind", "diverged"):
                with self.subTest(endpoint=endpoint, status=status):
                    replies = self.addon_qualification_fixture(sha=self.commit)
                    replies[endpoint] = self.reply({"status": status})
                    result, calls = self.run_gate("require_addon_tier3_lkgr", replies)
                    self.assertEqual(result.returncode, 1, result.stderr)
                    self.assertEqual(calls, list(replies)[: list(replies).index(endpoint) + 1])
                    self.assertIn("No successful Tier 3 CI and code-scanning gate", result.stderr)
        replies = self.addon_qualification_fixture(jobs=self.gate_jobs(self.pinned)[:1])
        result, calls = self.run_gate("require_addon_tier3_lkgr", replies)
        self.assertEqual(result.returncode, 1, result.stderr)
        self.assertEqual(calls, list(replies))
        self.assertIn("No successful Tier 3 CI and code-scanning gate", result.stderr)

    def test_addon_rejects_invalid_pin_before_api_calls(self):
        result, calls = self.run_gate(
            "require_addon_tier3_lkgr", {}, pin=self.addon_pin | {"commit": "a" * 39}
        )
        self.assertEqual(result.returncode, 1, result.stderr)
        self.assertEqual(calls, [])
        self.assertIn("Invalid Zammad add-on pin", result.stderr)

    def test_addon_retries_transient_run_lookup(self):
        replies = self.addon_qualification_fixture()
        runs = self.addon_exact_runs("schedule")
        replies[runs][:0] = [
            (1, "partial response", "gh: server error (HTTP 503)"),
            (1, "", 'Get "https://example.invalid/private": unexpected EOF'),
        ]
        result, calls = self.run_gate("require_addon_tier3_lkgr", replies)
        self.assertEqual(result.returncode, 0, result.stderr)
        self.assertEqual(calls[:3], [runs, runs, runs])
        self.assertIn(self.addon_runs("schedule"), calls[3:])
        self.assertNotIn("private", result.stdout + result.stderr)
        self.assertNotIn("partial response", result.stdout + result.stderr)

    def test_addon_fails_closed_without_retrying_http_4xx_or_invalid_json(self):
        runs = self.addon_exact_runs("schedule")
        main_compare = self.addon_compare(self.pinned, "main")
        for endpoint, failure, error in (
            (runs, (1, "", "gh: private response (HTTP 403)"), "Could not read"),
            (runs, (0, "invalid private JSON", ""), "Invalid add-on Tier 3 workflow evidence"),
            (runs, self.reply({})[0], "Invalid add-on Tier 3 workflow evidence"),
            (
                runs,
                (0, '{"workflow_runs": []}\n{"workflow_runs": []}', ""),
                "Invalid add-on Tier 3 workflow evidence",
            ),
            (main_compare, (1, "", "gh: private response (HTTP 404)"), "Could not compare"),
            (main_compare, (0, "invalid private JSON", ""), "Invalid commit comparison"),
        ):
            with self.subTest(endpoint=endpoint, failure=failure):
                replies = self.addon_qualification_fixture()
                replies[endpoint].insert(0, failure)
                result, calls = self.run_gate("require_addon_tier3_lkgr", replies)
                self.assertEqual(result.returncode, 1, result.stderr)
                self.assertEqual(calls, list(replies)[: list(replies).index(endpoint) + 1])
                self.assertIn(error, result.stderr)
                self.assertNotIn("private", result.stdout + result.stderr)


class ImagePublicationTests(unittest.TestCase):
    def test_input_tree_fingerprint_changes_for_mode_and_gitattributes(self):
        with tempfile.TemporaryDirectory() as directory:
            repo = Path(directory)
            subprocess.run(["git", "init", "--quiet"], cwd=repo, check=True)
            subprocess.run(["git", "config", "user.email", "test@example.invalid"], cwd=repo, check=True)
            subprocess.run(["git", "config", "user.name", "Synthetic Test"], cwd=repo, check=True)
            dockerfile = repo / "Dockerfile.test"
            attrs = repo / ".gitattributes"
            dockerfile.write_text("FROM scratch\n")
            attrs.write_text("Dockerfile.test text\n")
            subprocess.run(["git", "add", "."], cwd=repo, check=True)
            subprocess.run(["git", "commit", "--quiet", "-m", "initial"], cwd=repo, check=True)
            with patch.object(images, "ROOT", repo):
                images._tree_entry_cache.clear()
                first = images.source_tree_fingerprint()
                dockerfile.chmod(0o755)
                subprocess.run(["git", "add", "Dockerfile.test"], cwd=repo, check=True)
                subprocess.run(["git", "commit", "--quiet", "-m", "executable"], cwd=repo, check=True)
                images._tree_entry_cache.clear()
                mode_changed = images.source_tree_fingerprint()
                self.assertNotEqual(first, mode_changed)
                attrs.write_text("Dockerfile.test text eol=lf\n")
                subprocess.run(["git", "add", ".gitattributes"], cwd=repo, check=True)
                subprocess.run(["git", "commit", "--quiet", "-m", "attributes"], cwd=repo, check=True)
                images._tree_entry_cache.clear()
                attributes_changed = images.source_tree_fingerprint()
                self.assertNotEqual(mode_changed, attributes_changed)

    def test_git_archives_disable_autocrlf(self):
        script_paths = subprocess.check_output(
            ["git", "grep", "-Ilz", "-F", "archive", "--", "scripts", ":(exclude,glob)**/*.md"],
            cwd=ROOT, timeout=10,
        ).decode().split("\0")
        # Cover shell commands and literal subprocess argument lists.
        archive_command = re.compile(
            r'''\bgit(?:[ \t]+[^\s;&|]+)*?[ \t]+archive\b'''
            r'''|["']git["']\s*,\s*\[?\s*(?:["'][^"'\n]*["']\s*,\s*)*?["']archive["']'''
        )
        for path in filter(None, script_paths):
            source = (ROOT / path).read_text(encoding="utf-8").replace("\\\n", " ")
            for command in archive_command.findall(source):
                args = re.sub(r'''["',\[\]]''', " ", command).split()
                self.assertIn(" -c core.autocrlf=false ", " ".join(args), path)

    def test_synthetic_mail_policies_are_explicit_and_nightly_allows_only_its_owner(self):
        with tempfile.TemporaryDirectory() as directory:
            for mode in ["simulation", "nightly"]:
                with self.subTest(mode=mode):
                    target = Path(directory) / mode
                    subprocess.run(
                        [sys.executable, "-B", str(ROOT / "scripts/release/generate-simulation-env.py"),
                         str(ROOT), str(target), str(ROOT / "scripts/contracts/waha-simulation-server.mjs"),
                         *(["--installer-rehearsal"] if mode == "nightly" else [])],
                        check=True, capture_output=True, timeout=20,
                    )
                    keys = ("WASALX_TEST_EMAIL_RECIPIENT_ALLOWLIST", "WASALX_KEYCLOAK_PASSWORD_RESET_ENABLED",
                            "WASALX_FULL_QUALIFICATION_OWNER_EMAIL")
                    env = dict(line.rstrip("'").split("='", 1) for line in target.read_text().splitlines()
                               if line.startswith(tuple(key + "=" for key in keys)))
                    expected = [env["WASALX_FULL_QUALIFICATION_OWNER_EMAIL"]] if mode == "nightly" else []
                    self.assertEqual(json.loads(env["WASALX_TEST_EMAIL_RECIPIENT_ALLOWLIST"]), expected)
                    self.assertEqual(env["WASALX_KEYCLOAK_PASSWORD_RESET_ENABLED"],
                                     "true" if mode == "nightly" else "false")

    def test_signed_rehearsal_selects_fenced_keycloak_only_when_the_provider_is_packaged(self):
        overlay = (ROOT / "scripts/release/installer-nightly.compose.yaml").read_text()
        script = textwrap.dedent(overlay.split("      - |\n", 1)[1].split("      - --", 1)[0])
        script = script.replace("$$", "$").replace("/opt/keycloak/providers/wasalx-mail-fence.jar", '"$FENCE_JAR"')
        bash = "C:/Program Files/Git/bin/bash.exe" if os.name == "nt" else "bash"
        args = ["start", "--import-realm", "--spi-email-sender--provider=wasalx-fenced",
                "--spi-email-template--provider=wasalx-fenced"]
        record_exec = 'exec() { printf "%s\\n" "${@:2}"; exit 0; }\n'
        with tempfile.TemporaryDirectory() as directory:
            jar = Path(directory) / "wasalx-mail-fence.jar"
            for packaged in [False, True]:
                with self.subTest(packaged=packaged):
                    if packaged:
                        jar.write_bytes(b"fixture")
                    result = subprocess.check_output(
                        [bash, "--noprofile", "--norc", "-ec", record_exec + script, "--", *args],
                        env={**os.environ, "FENCE_JAR": jar.as_posix()}, text=True, timeout=10,
                    )
                    self.assertEqual(result.splitlines(), args if packaged else args[:2])

    def test_merge_group_and_tier3_select_all_ci_images(self):
        workflow = (ROOT / ".github/workflows/ci.yml").read_text()
        after_matrix_id = workflow.split("      - id: matrix\n", 1)[1]
        step = re.split(r"\n(?= {6}- | {2}\S)", after_matrix_id, maxsplit=1)[0]
        script = textwrap.dedent(step.split("        run: |\n", 1)[1])
        bash = "C:/Program Files/Git/bin/bash.exe" if os.name == "nt" else "bash"
        helpers = '''\
python3() {
    [[ "$*" == "scripts/release/images-by-digest.py matrix --ci" ]] || return 1
    "$TEST_PYTHON" -B "$@"
}
'''
        for event in ("merge_group", "schedule", "workflow_dispatch"):
            with self.subTest(event=event), tempfile.TemporaryDirectory() as directory:
                output = Path(directory) / "output"
                subprocess.run(
                    [bash, "--noprofile", "--norc", "-e", "-o", "pipefail", "-c", helpers + script],
                    cwd=ROOT, check=True, timeout=10,
                    env={**os.environ, "GITHUB_EVENT_NAME": event, "PUBLIC_ADDON_SOURCE": "",
                         "TEST_PYTHON": sys.executable, "GITHUB_OUTPUT": output.as_posix()},
                )
                values = dict(line.split("=", 1) for line in output.read_text().splitlines())
                self.assertEqual(set(values), {"matrix", "pr-images"})
                self.assertEqual(values["pr-images"], "false")
                selected = json.loads(values["matrix"])["include"]
                self.assertEqual(len(selected), 22)
                self.assertIn("production-secret-sidecar", [row["image"] for row in selected])
                self.assertEqual([row["dockerfile"] for row in selected],
                                 [row["dockerfile"] for row in images.catalog()] + ["Dockerfile.production-secret-sidecar"])

    def test_pr_matrix_ignores_isolated_dev_installer_workflow_edits(self):
        before = """\
name: ci
on: [pull_request, merge_group]
jobs:
  dev-install-dryrun:
    runs-on: ubuntu-24.04
    steps:
      - &shared
        run: git --version
      - run: python3 -B scripts/dev-install/test_container_install.py
  pr-images:
    runs-on: ubuntu-24.04
    steps:
      - *shared
      - run: docker --version
"""
        dev_only = before.replace(
            "      - run: python3 -B scripts/dev-install/test_container_install.py\n",
            "      - run: python3 -B scripts/dev-install/test_container_install.py\n"
            "      - run: python3 -B scripts/dev-install/test_pull_agent.py\n",
        )
        catalog = images.ci_catalog()
        all_images = [row["image"] for row in catalog]
        with tempfile.TemporaryDirectory() as directory:
            repo = Path(directory)
            workflow = repo / ".github/workflows/ci.yml"
            command = repo / "scripts/release/images-by-digest.py"
            for path in [
                "scripts/release/images-by-digest.py", "scripts/release/image_registry_retry.py",
                images.CATALOG_PATH, images.INSTALLER_CATALOG_PATH, "zammad-addon.json",
                *(row["dockerfile"] for row in catalog),
            ]:
                target = repo / path
                target.parent.mkdir(parents=True, exist_ok=True)
                target.write_bytes((ROOT / path).read_bytes())

            def git(*args):
                return subprocess.check_output(
                    ["git", "-c", "user.name=CI Fixture", "-c",
                     "user.email=ci-fixture@users.noreply.github.com", *args],
                    cwd=repo, timeout=10, stderr=subprocess.PIPE, text=True,
                ).strip()

            workflow.parent.mkdir(parents=True)
            workflow.write_text(before, encoding="utf-8")
            git("init", "--quiet")
            git("add", ".")
            git("commit", "--quiet", "-m", "Fixture base")
            base = git("rev-parse", "HEAD")
            image_step = dev_only.replace("docker --version", "docker version")
            cases = [
                ("dev step", dev_only, False, []),
                ("dev step with Docker input", dev_only, True, ["portal"]),
                ("shared anchor", dev_only.replace("git --version", "git version"), False, all_images),
                ("image step", image_step, False, all_images),
                ("image step with Docker input", image_step, True, all_images),
                ("workflow scope", dev_only.replace("name: ci", "name: changed"), False, all_images),
                ("unreadable workflow", dev_only + "invalid: [", False, all_images),
            ]
            for label, candidate, change_dockerfile, expected in cases:
                with self.subTest(label=label):
                    git("checkout", "--detach", "--quiet", base)
                    workflow.write_text(candidate, encoding="utf-8")
                    if change_dockerfile:
                        dockerfile = repo / "Dockerfile.portal"
                        dockerfile.write_bytes(dockerfile.read_bytes() + b"\n# Fixture change\n")
                    git("add", ".")
                    git("commit", "--quiet", "-m", "Fixture candidate")
                    output = subprocess.check_output(
                        [sys.executable, "-B", str(command), "matrix", "--ci", "--pull-request"],
                        cwd=repo, timeout=10, text=True,
                    )
                    self.assertEqual([row["image"] for row in json.loads(output)["include"]], expected)

    def test_portal_contact_email_is_passed_without_logging_commands(self):
        dockerfile = (ROOT / "Dockerfile.portal").read_text()
        build_stage = dockerfile.split(" AS build\n", 1)[1].split("\nFROM ", 1)[0]
        self.assertIn("\nARG PUBLIC_CONTACT_EMAIL=\nRUN pnpm build\n", build_stage)
        binding = "          PUBLIC_CONTACT_EMAIL: ${{ matrix.image == 'portal' && vars.PUBLIC_CONTACT_EMAIL || '' }}"
        for name, step_name in [("ci.yml", "Build and inspect without publication"),
                                ("branch-image.yml", "Build with BuildKit cache acceleration and inspect")]:
            with self.subTest(workflow=name):
                workflow = (ROOT / ".github/workflows" / name).read_text()
                step = workflow.split(f"      - name: {step_name}\n", 1)[1].split("\n      - ", 1)[0]
                self.assertIn(binding, step)
                self.assertEqual([line for line in workflow.splitlines() if "PUBLIC_CONTACT_EMAIL" in line], [binding])
                self.assertNotRegex(step, r"\b(?:echo|printenv|set\s+-x)\b")

    def test_build_records_the_portal_contact_input_and_rewrites_layer_timestamps(self):
        commit, tree, epoch = "a" * 40, "b" * 40, "1794938086"

        def invoke(args, **kwargs):
            if args[:4] == ["git", "-c", "core.autocrlf=false", "archive"]:
                with tarfile.open(args[5].removeprefix("--output="), "w") as archive:
                    archive.add(ROOT / row["dockerfile"], arcname=row["dockerfile"])
            return subprocess.CompletedProcess(args, 0)

        for image, contact_email in [("portal", " synthetic-contact "), ("portal", ""),
                                     ("secret-sidecar", " synthetic-contact "),
                                     ("production-secret-sidecar", " synthetic-contact ")]:
            row = {"image": image, "dockerfile": "Dockerfile." + image}
            with self.subTest(image=image, empty=not contact_email), tempfile.TemporaryDirectory() as directory, \
                    patch.object(images, "coordinates", return_value=(commit, tree)), \
                    patch.object(images, "run", return_value=epoch) as git, \
                    patch.object(images.subprocess, "run", side_effect=invoke) as execute, \
                    patch.object(images, "inspect_image", return_value={}), \
                    patch.dict(images.os.environ, {"SOURCE_DATE_EPOCH": "1", "PUBLIC_CONTACT_EMAIL": contact_email}):
                path = Path(directory) / "receipt.json"
                images.build(image, path, ci=image == "production-secret-sidecar")
                raw_receipt = path.read_text()
                git.assert_called_once_with("git", "log", "-1", "--format=%ct", commit, cwd=ROOT)
                args = execute.call_args.args[0]
                build_args = [value for flag, value in zip(args, args[1:]) if flag == "--build-arg"]
                self.assertEqual(args[:3], ("docker", "buildx", "build"))
                self.assertEqual(Path(args[args.index("--file") + 1]).name, row["dockerfile"])
                self.assertEqual(args[args.index("--output") + 1], "type=docker,rewrite-timestamp=true")
                self.assertIn("SOURCE_DATE_EPOCH=" + epoch, build_args)
                self.assertEqual([arg for arg in build_args if arg.startswith("PUBLIC_CONTACT_EMAIL")],
                                 ["PUBLIC_CONTACT_EMAIL"] if image == "portal" else [])
                self.assertIn("--provenance=false", args)
                self.assertIn("--sbom=false", args)
                receipt = json.loads(raw_receipt)
                if image == "portal":
                    self.assertEqual(receipt["contactEmailSha256"], images.sha256(contact_email.encode()))
                else:
                    self.assertNotIn("contactEmailSha256", receipt)
                self.assertNotIn("synthetic-contact", raw_receipt)

    def test_foundation_postgres_apk_installs_only_exact_versions(self):
        dockerfile = (ROOT / "Dockerfile.foundation-postgres").read_text(encoding="utf-8")
        commands = [
            shlex.split(command)
            for line in images.instructions(dockerfile)
            if line.startswith("RUN ")
            for command in re.split(r"&&|\|\||;", line[4:])
        ]
        install_commands = (["apk", "add"], ["/bin/sh", "/tmp/apk-add-with-retry.sh"])
        installs = [command[2:] for command in commands if command[:2] in install_commands]
        self.assertTrue(installs, "Expected a package install in the PostgreSQL Dockerfile")
        for args in installs:
            packages = [arg for arg in args if arg != "--no-cache"]
            self.assertTrue(packages)
            for package in packages:
                with self.subTest(package=package):
                    self.assertRegex(package, r"^[a-z0-9_.+-]+=[0-9][a-zA-Z0-9_.+-]*-r[0-9]+$")

    def test_foundation_postgres_build_rejects_postgresql_19(self):
        row = {"image": "foundation-postgres", "dockerfile": "Dockerfile.foundation-postgres"}

        def archive_source(args, **kwargs):
            with tarfile.open(args[5].removeprefix("--output="), "w") as archive:
                archive.add(ROOT / row["dockerfile"], arcname=row["dockerfile"])

        with tempfile.TemporaryDirectory() as directory, \
                patch.object(images, "catalog", return_value=[row]), \
                patch.object(images, "coordinates", return_value=("a" * 40, "b" * 40)), \
                patch.object(images, "run", side_effect=["1794938086", "postgres (PostgreSQL) 19.0"]) as commands, \
                patch.object(images.subprocess, "run", side_effect=archive_source), \
                patch.object(images, "registry_output"), \
                patch.object(images, "inspect_image", return_value={}):
            receipt = Path(directory) / "receipt.json"
            with self.assertRaisesRegex(ValueError, "foundation-postgres must run PostgreSQL 18"):
                images.build(row["image"], receipt)
            self.assertFalse(receipt.exists())
            commands.assert_called_with(
                "docker", "run", "--rm", "--network", "none", "--pull", "never",
                "ghcr.io/wasalx/foundation-postgres:" + "a" * 40, "--version",
            )

    def test_zammad_redis_build_requires_the_compose_major_minor(self):
        row = {"image": "zammad-redis", "dockerfile": "Dockerfile.zammad-redis"}
        compose = f"services:\n  zammad-redis:\n    image: redis:8.19-alpine@sha256:{'a' * 64}\n".encode()
        real_run = subprocess.run

        def run_command(args, **kwargs):
            if args[0] == "ruby":
                return real_run(args, **kwargs)
            if args[:2] == ("git", "log"):
                return subprocess.CompletedProcess(args, 0, stdout="1794938086")
            if args[:2] == ("docker", "run"):
                self.assertEqual(args, (
                    "docker", "run", "--rm", "--network", "none", "--pull", "never",
                    "--entrypoint", "redis-server", "ghcr.io/wasalx/zammad-redis:" + "a" * 40, "--version",
                ))
                return subprocess.CompletedProcess(args, 0, stdout=version)
            with tarfile.open(args[5].removeprefix("--output="), "w") as archive:
                archive.add(ROOT / row["dockerfile"], arcname=row["dockerfile"])
                member = tarfile.TarInfo("compose.full.yaml")
                member.size = len(compose)
                archive.addfile(member, io.BytesIO(compose))

        for version, matches in [
            ("Redis server v=8.19.1 sha=00000000:0", True),
            ("Redis server v=8.20.0 sha=00000000:0", False),
            ("Redis server v=9.0.0 sha=00000000:0", False),
            ("Redis server version unavailable", False),
        ]:
            with self.subTest(version=version), tempfile.TemporaryDirectory() as directory, \
                    patch.object(images, "catalog", return_value=[row]), \
                    patch.object(images, "coordinates", return_value=("a" * 40, "b" * 40)), \
                    patch.object(images.subprocess, "run", side_effect=run_command), \
                    patch.object(images, "registry_output"), \
                    patch.object(images, "inspect_image", return_value={}):
                receipt = Path(directory) / "receipt.json"
                if matches:
                    images.build(row["image"], receipt)
                    self.assertTrue(receipt.is_file())
                else:
                    with self.assertRaisesRegex(ValueError, r"zammad-redis must match Compose Redis 8\.19\.x"):
                        images.build(row["image"], receipt)
                    self.assertFalse(receipt.exists())

    def test_loaded_config_checks_exported_bytes_and_manifest_binding(self):
        raw = b'{"os":"linux","architecture":"amd64","config":{"Labels":{}}}'
        digest = images.sha256(raw)
        name = "blobs/sha256/" + digest[7:]

        def exported(config=raw, target=name, duplicate=False):
            stream = io.BytesIO()
            with tarfile.open(fileobj=stream, mode="w") as archive:
                entries = [(name, config), ("manifest.json", json.dumps([{"Config": target}]).encode())]
                if duplicate:
                    entries.append((name, config))
                for path, data in entries:
                    member = tarfile.TarInfo(path)
                    member.size = len(data)
                    archive.addfile(member, io.BytesIO(data))
            stream.seek(0)
            return stream

        self.assertEqual(images.loaded_config(exported(), digest), {"configDigest": digest, "config": json.loads(raw)})
        for stream in [exported(config=raw + b" "), exported(target="wrong.json"), exported(duplicate=True)]:
            with self.assertRaises(ValueError):
                images.loaded_config(stream, digest)
        trailing = exported().getvalue() + b"\0" * (128 * 1024)
        with patch.object(images.subprocess, "Popen") as factory:
            child = factory.return_value.__enter__.return_value
            child.stdout = io.BytesIO(trailing)
            child.wait.return_value = 0
            self.assertEqual(images.inspect_loaded_config("fixture:local", digest)["configDigest"], digest)
            self.assertEqual(child.stdout.tell(), len(trailing), "drain the export before waiting for Docker")
            child.stdout = io.BytesIO(trailing)
            child.wait.return_value = 1
            with self.assertRaises(ValueError):
                images.inspect_loaded_config("fixture:local", digest)
            child.kill.assert_called_once()

    def test_addon_source_uses_the_pin_and_rejects_overrides(self):
        pin = json.loads((ROOT / "zammad-addon.json").read_text())
        source = {"repository": "https://github.com/" + pin["repository"], "commit": pin["commit"]}
        with patch.dict(images.os.environ, {"PUBLIC_ADDON_SOURCE": ""}):
            rows = images.matrix()["include"]
        self.assertEqual(len(rows), 21)
        self.assertFalse(any(r["pending"] for r in rows))
        addon_sources = {"zammad": source, "workspace-configurator": source}
        self.assertEqual({r["image"]: r["addonSource"] for r in rows if r["addonSource"]}, addon_sources)
        with patch.dict(images.os.environ, {"PUBLIC_ADDON_SOURCE": json.dumps(source)}):
            rows = images.matrix()["include"]
        self.assertFalse(any(r["pending"] for r in rows))
        self.assertEqual({r["image"]: r["addonSource"] for r in rows if r["addonSource"]}, addon_sources)
        for bad in [{**source, "repository": "https://user:password@github.com/example/addon"},
                    {**source, "commit": "main"}, {**source, "extra": "value"},
                    {**source, "commit": "a" * 40}, {**source, "repository": "https://github.com/example/addon"}]:
            with self.assertRaises(ValueError):
                images.public_addon_source(json.dumps(bad))

    def test_catalog_is_the_release_contract_and_covers_compose_builds(self):
        rows = images.catalog()
        contract = (ROOT / "scripts/release/artifact-contract.mjs").read_text()
        self.assertIn('new URL("./product-images.json", import.meta.url)', contract)
        self.assertEqual(len(rows), 21)
        paths = {r["dockerfile"] for r in rows}
        for name in ["compose.yaml", "compose.full.yaml"]:
            self.assertTrue(set(re.findall(r"dockerfile: ([^\s]+)", (ROOT / name).read_text())) <= paths)
        self.assertIn("infra/docker/Dockerfile.zammad", paths)
        self.assertNotIn("Dockerfile.production-secret-sidecar", paths)
        self.assertNotIn("zammad-package", (ROOT / ".dockerignore").read_text().splitlines())

    def test_zammad_docker_pin_contract_checks_every_addon_field(self):
        pin = json.loads((ROOT / "zammad-addon.json").read_text(encoding="utf-8"))
        dockerfile = (ROOT / "infra/docker/Dockerfile.zammad").read_text(encoding="utf-8")
        fields = {
            "repository": "WASALX_ADDON_REPOSITORY",
            "commit": "WASALX_ADDON_COMMIT",
            "tarballSha256": "WASALX_ADDON_TARBALL_SHA256",
            "packageVersion": "WASALX_PACKAGE_VERSION",
            "packageSha256": "WASALX_PACKAGE_SHA256",
        }
        self.assertEqual(images.zammad_pin_contract(), pin)
        for field, argument in fields.items():
            with self.subTest(field=field), tempfile.TemporaryDirectory() as directory:
                root = Path(directory)
                (root / "infra/docker").mkdir(parents=True)
                (root / "zammad-addon.json").write_text(json.dumps(pin), encoding="utf-8")
                (root / "infra/docker/Dockerfile.zammad").write_text(
                    dockerfile.replace(f"ARG {argument}={pin[field]}", f"ARG {argument}=invalid"),
                    encoding="utf-8",
                )
                with patch.object(images, "ROOT", root):
                    with self.assertRaises(ValueError):
                        images.zammad_pin_contract()

    def test_zammad_build_contract_matches_real_build_plan(self):
        pin = json.loads((ROOT / "zammad-addon.json").read_text(encoding="utf-8"))
        dockerfile = ROOT / "infra/docker/Dockerfile.zammad"
        self.assertEqual(images.zammad_build_contract(dockerfile, pin), pin)
        source = dockerfile.read_text(encoding="utf-8")
        checks = {
            '"$WASALX_ADDON_TARBALL_SHA256" /src': "source downloader",
            "/tmp/zammad-packages/wasalx-${WASALX_PACKAGE_VERSION}.zpm": "package install",
            'sha256sum --check --strict /tmp/wasalx.sha256': "package checksum",
        }
        for needle, label in checks.items():
            with self.subTest(command=label):
                with tempfile.TemporaryDirectory() as directory:
                    path = Path(directory) / "Dockerfile.zammad"
                    path.write_text(source.replace(needle, "invalid", 1), encoding="utf-8")
                    with self.assertRaisesRegex(ValueError, "source contract"):
                        images.zammad_build_contract(path, pin)

    def test_main_publish_matrix_is_generated_from_catalog(self):
        workflow = (ROOT / ".github/workflows/branch-image.yml").read_text()
        self.assertIn("matrix: ${{ fromJSON(needs.matrix.outputs.matrix) }}", workflow)
        self.assertNotIn("        image:\n          - portal", workflow)
        self.assertIn("python3 scripts/release/images-by-digest.py matrix", workflow)
        self.assertEqual(len(images.matrix()["include"]), 21)

    def test_hosted_builds_use_the_chainguard_mirror_before_building(self):
        config = ".github/buildkit.toml"
        workflows = {
            "ci.yml": {
                "images": "Build and inspect without publication",
                "keycloak-identity": "Build the pinned Keycloak image and run the isolated identity cases",
            },
            "branch-image.yml": {
                "publish": "Build with BuildKit cache acceleration and inspect",
            },
        }
        for filename, builds in workflows.items():
            jobs = mirrors.load_compose((ROOT / ".github/workflows" / filename).read_bytes())["jobs"]
            for job, build_name in builds.items():
                with self.subTest(workflow=filename, job=job):
                    steps = jobs[job]["steps"]
                    build = next(step for step in steps if step.get("name") == build_name)
                    configs = [
                        step["with"].get("buildkitd-config")
                        for step in steps[:steps.index(build)]
                        if step.get("uses", "").startswith("docker/setup-buildx-action@")
                    ]
                    self.assertEqual(configs, [config], "BuildKit must load the shared registry mirror")
                    if job == "keycloak-identity":
                        self.assertIn("docker buildx build --load", build["run"])
        with (ROOT / config).open("rb") as handle:
            registry = tomllib.load(handle)["registry"]
        self.assertEqual(registry, {"cgr.dev": {"mirrors": ["public.ecr.aws"]}})

    def test_wolfi_dockerfiles_use_the_bounded_apk_helper(self):
        dockerfiles = subprocess.check_output(
            ["git", "ls-files", "-z", "--", ":(glob)**/Dockerfile", ":(glob)**/Dockerfile.*",
             ":(icase,glob)**/*.dockerfile"],
            cwd=ROOT,
            timeout=10,
        ).decode().split("\0")
        remote_apk = re.compile(
            r"""(?:^|[\s/"';&|])apk(?=[\s"',])(?P<options>[^;&|]*?)\b(?:add|fetch|update)\b"""
        )
        helper_users = set()
        for path in filter(None, dockerfiles):
            base = ""
            copied = False
            with self.subTest(dockerfile=path):
                for line in images.instructions((ROOT / path).read_text(encoding="utf-8")):
                    fields = line.split(maxsplit=1)
                    if len(fields) != 2:
                        continue
                    instruction, arguments = fields
                    if instruction.upper() == "FROM":
                        base = arguments.split()[0]
                        copied = False
                    elif instruction.upper() == "COPY" and arguments == f"{APK_RETRY_HELPER} /tmp/apk-add-with-retry.sh":
                        copied = True
                    elif instruction.upper() == "RUN":
                        for apk in remote_apk.finditer(arguments):
                            if "--no-network" in apk["options"].split():
                                continue
                            self.assertRegex(
                                base,
                                r"^docker\.io/library/[^:]+:[^@]+-alpine@sha256:",
                                f"{path}: use {APK_RETRY_HELPER} for Wolfi package fetches",
                            )
                        if "/tmp/apk-add-with-retry.sh" in arguments:
                            self.assertTrue(copied, f"{path}: copy the helper into the current stage")
                            self.assertRegex(arguments, r"^/bin/sh /tmp/apk-add-with-retry\.sh ")
                            helper_users.add(path)
        self.assertIn("Dockerfile.workspace-configurator", helper_users)
        self.assertEqual(
            {row["image"] for row in images.matrix([APK_RETRY_HELPER], pull_request=True)["include"]},
            {row["image"] for row in images.catalog() if row["dockerfile"] in helper_users},
        )

    def test_wolfi_apk_retries_only_temporary_fetch_errors(self):
        fixture = r"""
timeout() {
    printf 'timeout %s\n' "$*" >> "$calls"
    shift 3
    if [ "$scenario" = deadline ]; then return 137; fi
    "$@"
}
apk() {
    printf '%s\n' 'repository details: https://example.invalid/internal-registry'
    case "$scenario" in
        clean) return 0 ;;
        temporary|network-timeout)
            if [ "$(wc -l < "$calls")" -gt 1 ]; then return 0; fi
            ;;
        missing)
            printf '%s\n' 'ERROR: unable to select packages:' >&2
            printf '%s\n' '  example-1.2.4:' '    breaks: world[example=1.2.3]' >&2
            return 6
            ;;
        fetch)
            # apk exits with the number of packages that failed to install.
            if [ "$(wc -l < "$calls")" -gt 1 ]; then return 0; fi
            printf 'ERROR: example-1.2.3: %s\n' "$message" >&2
            return 1
            ;;
        index)
            if [ "$(wc -l < "$calls")" -gt 1 ]; then return 0; fi
            printf 'WARNING: fetching https://user:hidden@internal-registry.invalid/os: %s\n' "$message" >&2
            printf '%s\n' 'ERROR: unable to select packages:' '  example (no such package):' >&2
            return 1
            ;;
        unknown)
            printf '%s\n' 'ERROR: example-1.2.3: No space left on device' >&2
            return 1
            ;;
    esac
    if [ "$scenario" = temporary ]; then
        printf '%s\n' 'ERROR: example-1.2.3: temporary error (try again later)' >&2
    else
        printf '%s\n' 'ERROR: example-1.2.3: operation timed out' >&2
    fi
    if [ "$scenario" = signature ]; then
        printf '%s\n' 'ERROR: example-1.2.3: UNTRUSTED signature' >&2
        return 7
    fi
    return 3
}
sleep() { printf 'sleep %s\n' "$1" >> "$backoff"; }
set -- 'example=1.2.3'
. "$helper"
"""
        apk_call = "timeout -s KILL 120 apk add --no-cache example=1.2.3"
        temporary = "temporary fetch error or network timeout"
        cases = [
            ("clean", "", 0, 1, []),
            ("temporary", "", 0, 2, [temporary]),
            ("network-timeout", "", 0, 2, [temporary]),
            ("exhausted", "", 3, 2, [temporary, "attempt 2/2"]),
            ("deadline", "", 137, 2, ["attempt exceeded 120s or was killed"]),
            ("signature", "", 7, 1, ["package or repository verification failed", "Not retrying"]),
            ("missing", "", 6, 1, ["a requested package version is not available; update its pin",
                                   "breaks: world[example=1.2.3]", "Not retrying"]),
            ("unknown", "", 1, 1, ["install failed", "ERROR: example-1.2.3: No space left on device",
                                   "Not retrying"]),
        ]
        # Run 49403387648 exited 1 on its first attempt because the helper knew
        # only two of the messages apk prints for a failed fetch.
        for message in [
            "temporary error (try again later)",
            "operation timed out",
            "network connection aborted",
            "could not connect to server (check repositories file)",
            "network error (check Internet connection and firewall)",
            "DNS lookup error",
            "remote server returned error (try 'apk update')",
            "package mentioned in index not found (try 'apk update')",
            "IO ERROR",
        ]:
            cases.append(("fetch", message, 0, 2, [temporary, f"ERROR: example-1.2.3: {message}"]))
            cases.append(("index", message, 0, 2, [temporary, f"WARNING: fetching <repository>: {message}"]))
        for scenario, message, status, attempts, diagnostics in cases:
            with self.subTest(scenario=scenario, message=message), tempfile.TemporaryDirectory() as directory:
                calls = Path(directory) / "calls"
                backoff = Path(directory) / "backoff"
                result = subprocess.run(
                    ["sh", "-c", fixture],
                    capture_output=True,
                    text=True,
                    timeout=10,
                    env={**os.environ, "helper": str(ROOT / APK_RETRY_HELPER), "scenario": scenario,
                         "message": message, "calls": str(calls), "backoff": str(backoff)},
                )
                self.assertEqual(result.returncode, status, result.stderr)
                self.assertEqual(calls.read_text().splitlines(), [apk_call] * attempts)
                if attempts == 2:
                    self.assertEqual(backoff.read_text(), "sleep 2\n")
                else:
                    self.assertFalse(backoff.exists())
                for diagnostic in diagnostics:
                    self.assertIn(diagnostic, result.stderr)
                if not diagnostics:
                    self.assertEqual(result.stderr, "")
                for private in ["internal-registry", "hidden"]:
                    self.assertNotIn(private, result.stdout + result.stderr)

    def test_pull_request_matrix_selects_union_of_literal_context_inputs(self):
        rows = images.matrix()["include"]
        narrow = {
            "Dockerfile.foundation-postgres": "foundation-postgres",
            "scripts/release/test-foundation-postgres.sh": "foundation-postgres",
            "app/page.tsx": "portal",
            "services/invitation-mailer/src/removed.ts": "invitation-mailer",
            "scripts/release/test-foundation-keycloak.sh": "foundation-keycloak",
            "infra/docker/full/keycloak/bootstrap-user.mjs": "foundation-keycloak",
            "infra/docker/full/keycloak/wasalx-realm.json": "foundation-keycloak",
            "infra/docker/full/keycloak/mail-fence/AllowedEmailSenderFactory.java": "foundation-keycloak",
            "infra/docker/full/otel/collector.yaml": "production-otel",
            "tools/dev-secret-sidecar.mjs": "secret-sidecar",
            "infra/docker/Dockerfile.zammad": "zammad",
            "infra/docker/full/zammad/entrypoint.rb": "zammad",
        }
        for path, image in narrow.items():
            with self.subTest(path=path):
                self.assertEqual(images.matrix([path], pull_request=True)["include"],
                                 [row for row in rows if row["image"] == image])
        self.assertEqual(images.matrix(["compose.full.yaml"], pull_request=True)["include"],
                         [row for row in rows if row["image"] in {"foundation-keycloak", "zammad-redis"}])
        paths = ["packages/core/src/index.ts", "Dockerfile.foundation-postgres", "unmapped/new-file"]
        self.assertEqual([row["image"] for row in images.matrix(paths, pull_request=True)["include"]],
                         ["portal", "control-api", "connector-worker", "invitation-mailer",
                          "tenant-provisioner", "tenant-workspace-controller", "workspace-provider", "foundation-postgres"])
        self.assertEqual(images.matrix(["docs/guide/intro.md", "unmapped/new-file"], pull_request=True),
                         {"include": []})
        runbook = (ROOT / "docs/runbooks/images-by-digest.md").read_text(encoding="utf-8")
        self.assertIn("A PR path that matches no image input selects no image.", " ".join(runbook.split()))

    def test_pull_request_ci_selects_production_sidecar_inputs(self):
        row = {"image": "production-secret-sidecar", "dockerfile": "Dockerfile.production-secret-sidecar",
               "pending": False, "addonSource": None}
        for path in ["Dockerfile.production-secret-sidecar", "tools/production-secret-sidecar.mjs",
                     "release/installer-images.json"]:
            with self.subTest(path=path):
                self.assertEqual(images.matrix([path], pull_request=True, ci=True), {"include": [row]})
        shared = images.matrix([APK_RETRY_HELPER], pull_request=True, ci=True)["include"]
        self.assertIn(row, shared)
        self.assertIn("secret-sidecar", {entry["image"] for entry in shared})
        dev = images.matrix(["tools/dev-secret-sidecar.mjs"], pull_request=True, ci=True)["include"]
        self.assertEqual([entry["image"] for entry in dev], ["secret-sidecar"])

    def test_pull_request_matrix_selects_addon_staging_inputs(self):
        addon_images = {"zammad", "workspace-configurator"}
        for path, expected in {
            "tests/fixtures/portal-mail-native/followup-body.txt": addon_images,
            "tests/portal-delegation-test.rb": addon_images,
            "tests/zammad-redis-tls.test.rb": addon_images,
            "zammad-package/product.rb": addon_images,
            "build/zammad/wasalx.zpm": addon_images | {"portal"},
            "build/addon-licenses/LICENSE": addon_images | {"portal"},
            "scripts/fetch-zammad-addon.mjs": addon_images,
        }.items():
            with self.subTest(path=path):
                rows = images.matrix([path], pull_request=True)["include"]
                self.assertEqual({row["image"] for row in rows}, expected)

    def test_pull_request_matrix_reruns_all_for_shared_build_inputs(self):
        rows = images.matrix()["include"]
        for path in ["scripts/release/images-by-digest.py", "scripts/release/image_registry_retry.py",
                     ".github/buildkit.toml",
                     ".github/actions/ci-buildx/action.yml",
                     "scripts/release/prepare-buildx-cache.sh",
                     "scripts/release/fetch-verified-asset.sh",
                     ".dockerignore", ".gitattributes", "scripts/release/.gitattributes",
                     "Dockerfile.portal.dockerignore", "infra/docker/Dockerfile.zammad.dockerignore",
                     "infra/docker/.gitattributes", "scripts/release/product-images.json", "zammad-addon.json"]:
            with self.subTest(path=path):
                self.assertEqual(images.matrix(["app/page.tsx", path], pull_request=True)["include"], rows)

    def test_pull_request_matrix_ignores_publish_workflow(self):
        paths = [".github/workflows/branch-image.yml"]
        self.assertEqual(images.matrix(paths, pull_request=True), {"include": []})
        self.assertEqual(images.matrix(paths + ["app/page.tsx"], pull_request=True),
                         images.matrix(["app/page.tsx"], pull_request=True))

    def test_pull_request_matrix_reruns_all_if_a_dockerfile_cannot_be_mapped(self):
        with tempfile.TemporaryDirectory() as directory, patch.object(images, "ROOT", Path(directory)):
            rows = [{"image": "known", "dockerfile": "Dockerfile.known"},
                    {"image": "unknown", "dockerfile": "Dockerfile.unknown"}]
            (images.ROOT / "Dockerfile.known").write_text("COPY app /app")
            (images.ROOT / "Dockerfile.unknown").write_text('COPY ["src", "/src"]')
            self.assertEqual(images.changed_images(rows, ["unmapped/new-file"], pull_request=True), rows)

    def test_matrix_command_selects_pr_diff_legacy_base_and_full_catalog(self):
        base = "a" * 40
        script = ROOT / "scripts/release/images-by-digest.py"
        all_images = [row["image"] for row in images.catalog()]
        self.assertEqual(len(all_images), 21)
        for flags, diff_base, diff, expected in [
            (["--pull-request"], "HEAD^1", b"packages/core/src/index.ts\0",
             ["portal", "control-api", "connector-worker", "invitation-mailer", "tenant-provisioner",
              "tenant-workspace-controller", "workspace-provider"]),
            (["--ci", "--pull-request"], "HEAD^1", b"tools/production-secret-sidecar.mjs\0",
             ["production-secret-sidecar"]),
            (["--base-sha", base], base, b"app/page.tsx\0", ["portal"]),
            (["--base-sha", base], base, b"packages/core/src/index.ts\0", all_images),
            (["--base-sha", base], base, b"unmapped/new-file\0", all_images),
            (["--base-sha", base], base, b"docs/image.md\0", []),
            (["--base-sha", base], base, subprocess.CalledProcessError(128, "git diff"), all_images),
            ([], None, None, all_images),
        ]:
            with (self.subTest(flags=flags, diff=diff), io.StringIO() as stdout, redirect_stdout(stdout),
                  patch.object(sys, "argv", [str(script), "matrix", *flags]),
                  patch.object(subprocess, "check_output", return_value=diff,
                               side_effect=diff if isinstance(diff, Exception) else None) as git):
                runpy.run_path(str(script), run_name="__main__")
                self.assertEqual([row["image"] for row in json.loads(stdout.getvalue())["include"]], expected)
                if diff_base is None:
                    git.assert_not_called()
                else:
                    git.assert_called_once_with(
                        ["git", "diff", "--name-only", "-z", "--no-ext-diff", "--no-renames", diff_base, "HEAD", "--"],
                        cwd=ROOT)

    def test_context_map_handles_copy_continuations_and_refuses_unknown_context_syntax(self):
        self.assertEqual(images.context_sources("COPY\t./a//b \\\n  # Comment\n  local/ /app/\n"
                                                "ADD https://example.invalid/source /source\n"
                                                "COPY --from=build /src /dst\n"), {"a/b", "local"})
        for instruction in ["COPY . /app", "COPY src/*.ts /app/", 'COPY ["src", "/app"]',
                            "RUN --mount=target=/src true", "ONBUILD COPY src /app"]:
            with self.subTest(instruction=instruction):
                self.assertIsNone(images.context_sources(instruction))

    def test_all_metadata_contracts_have_exact_source_identity_and_pinned_bases(self):
        for row in images.ci_catalog():
            with self.subTest(image=row["image"]):
                base, labels, environment = images.metadata_contract((ROOT / row["dockerfile"]).read_text(), "a" * 40, "b" * 40)
                self.assertEqual(labels["org.opencontainers.image.revision"], "a" * 40)
                self.assertEqual(labels["io.wasalx.source.tree"], "b" * 40)
                self.assertTrue(base == "scratch" or "@sha256:" in base)
                images.validate_metadata({"Labels": labels, "Env": [k + "=" + v for k, v in environment.items()]}, {}, labels, environment)

    def test_metadata_rejects_unknown_values(self):
        for bad in [{"Labels": {"unexpected": "value"}}, {"Env": ["UNEXPECTED=value"]}, {"OnBuild": ["RUN true"]}]:
            with self.assertRaises(ValueError):
                images.validate_metadata(bad, {}, {}, {})
        with self.assertRaises(ValueError):
            images.metadata_contract("FROM ubuntu:latest", "a" * 40, "b" * 40)

    def test_manifest_uses_config_digest_instead_of_image_inspect_id(self):
        digest = "sha256:" + "1" * 64
        manifest = {"mediaType": "application/vnd.oci.image.manifest.v1+json", "config": {"digest": digest}}
        images.verify_manifest(manifest, digest)
        for bad in [{**manifest, "mediaType": "application/vnd.oci.image.index.v1+json"},
                    {**manifest, "config": {"digest": "sha256:" + "2" * 64}}]:
            with self.assertRaises(ValueError):
                images.verify_manifest(bad, digest)

    def test_layer_inspection_rejects_credentials_and_unsafe_members(self):
        def inspect(name, content, licenses=None, public_members=None):
            inner = io.BytesIO()
            with tarfile.open(fileobj=inner, mode="w") as archive:
                member = tarfile.TarInfo(name)
                member.size = len(content)
                archive.addfile(member, io.BytesIO(content))
            outer = io.BytesIO()
            with tarfile.open(fileobj=outer, mode="w") as archive:
                member = tarfile.TarInfo("layer.tar")
                member.size = len(inner.getvalue())
                archive.addfile(member, io.BytesIO(inner.getvalue()))
            outer.seek(0)
            with tarfile.open(fileobj=outer) as archive:
                return images.inspect_layers(archive, ["layer.tar"], 0, licenses=licenses, public_members=public_members)
        self.assertEqual(inspect("app/public.txt", b"public"), 1)
        self.assertEqual(inspect("app/binary", b"-----BEGIN PRIVATE KEY-----"), 1)
        public = {"app/.env": {"type": "file", "sha256": images.sha256(b"public fixture")}}
        self.assertEqual(inspect("app/.env", b"public fixture", public_members=public), 1)
        with self.assertRaises(ValueError):
            inspect("app/.env", b"changed", public_members=public)
        license_path = "usr/share/licenses/wasalx-zammad-addon/LICENSE"
        expected = {license_path: images.sha256(b"public licence")}
        self.assertEqual(inspect(license_path, b"public licence", expected), 1)
        for name, raw in [(license_path, b"changed"), ("app/unrelated", b"public licence")]:
            with self.assertRaises(ValueError):
                inspect(name, raw, expected)
        for name, data in [("../escape", b"x"), ("app/.env", b"x"), ("root/.ssh/key", b"x"),
                           ("app/key", b"-----BEGIN PRIVATE KEY-----\n" + (b"A" * 64 + b"\n") * 2)]:
            with self.subTest(name=name), self.assertRaises(ValueError):
                inspect(name, data)

    def test_public_key_content_requires_the_entire_reviewed_material_at_chunk_boundaries(self):
        pem = b"-----BEGIN PRIVATE KEY-----\n" + (b"A" * 64 + b"\n") * 2 + b"-----END PRIVATE KEY-----"
        digest = images.hashlib.sha256(pem).hexdigest()
        data = b"x" * (1024 * 1024 - 10) + pem
        images.inspect_content(io.BytesIO(data), {digest})
        for bad in [pem, pem.replace(b"\nA", b"\nB", 1), b"ghp_" + b"a" * 40]:
            with self.assertRaises(ValueError):
                images.inspect_content(io.BytesIO(bad), set() if bad == pem else {digest})

    def test_copied_zammad_keys_require_verified_manifest_and_layer_bytes(self):
        pem = b"-----BEGIN PRIVATE KEY-----\n" + (b"A" * 64 + b"\n") * 2 + b"-----END PRIVATE KEY-----"
        layer = io.BytesIO()
        with tarfile.open(fileobj=layer, mode="w") as archive:
            for name in ["opt/zammad/fixture/key.pem", "unrelated/key.pem", "opt/zammad/.env"]:
                entry = tarfile.TarInfo(name)
                entry.size = len(pem)
                archive.addfile(entry, io.BytesIO(pem))
        blob = gzip.compress(layer.getvalue(), mtime=0)
        for case in ["valid", "manifest-mismatch", "layer-mismatch"]:
            descriptor = images.sha256(blob) if case != "layer-mismatch" else "sha256:" + "0" * 64
            manifest = json.dumps({"layers": [{"mediaType": "application/vnd.oci.image.layer.v1.tar+gzip", "digest": descriptor}]}).encode()
            reference = "ghcr.io/zammad/zammad@" + images.sha256(manifest)
            def response(request, **kwargs):
                url = request if isinstance(request, str) else request.full_url
                if "/token?" in url:
                    return io.BytesIO(b'{"token":"public-fixture"}')
                if "/manifests/" in url:
                    return io.BytesIO(manifest + (b" " if case == "manifest-mismatch" else b""))
                return io.BytesIO(blob)
            with self.subTest(case=case), patch.object(images, "ZAMMAD_PUBLIC_BASE", reference), \
                    patch.object(images, "_zammad_public_contract", None), patch.object(images.urllib.request, "urlopen", side_effect=response):
                if case == "valid":
                    self.assertEqual(images.zammad_public_contract(), {"keys": {"opt/zammad/fixture/key.pem": {images.hashlib.sha256(pem).hexdigest()}, "opt/zammad/.env": {images.hashlib.sha256(pem).hexdigest()}}, "members": {"opt/zammad/.env": {"type": "file", "sha256": images.sha256(pem)}}})
                else:
                    with self.assertRaises(ValueError):
                        images.zammad_public_contract()
                    self.assertIsNone(images._zammad_public_contract)

    def test_receipt_download_reads_exact_run_and_exposes_only_the_verified_set(self):
        api = f"repos/{images.REPOSITORY}/actions"
        list_command = ["gh", "api", "--paginate", "--slurp", f"{api}/runs/123/artifacts?per_page=100"]
        names = ["portal", "control-api"]
        files = {f"{name}.json": json.dumps({"image": name}).encode() for name in names}

        expected_archives = [
            receipt_zip("portal.json", files["portal.json"]),
            receipt_zip("control-api.json", files["control-api.json"],
                        mode=stat.S_IFREG | 0o644, compression=zipfile.ZIP_DEFLATED),
        ]
        expected_metadata = [
            receipt_metadata(name, artifact_id, payload)
            for artifact_id, (name, payload) in enumerate(zip(names, expected_archives), start=1)
        ]
        oversized = b"x" * (images.RECEIPT_MAX_BYTES + 1)
        special_modes = {"symlink": stat.S_IFLNK, "fifo": stat.S_IFIFO,
                         "device": stat.S_IFCHR, "directory": stat.S_IFDIR}
        for failure, message in [
            (None, None),
            ("missing", "Expected exactly one receipt per catalog image"),
            ("duplicate", "Expected exactly one receipt per catalog image"),
            ("expired", "Unavailable or invalid metadata"),
            ("metadata-size", "Invalid archive size metadata"),
            ("archive-size", "Archive too large"),
            ("digest", "Archive digest mismatch"),
            ("member", "Unexpected archive members"),
            ("member-size", "Decompressed member too large"),
            ("compression", "Unsupported archive compression"),
            *((kind, "Non-regular archive member") for kind in special_modes),
            ("transport", "Download failed for receipt image-published-control-api"),
        ]:
            metadata = copy.deepcopy(expected_metadata)
            archives = expected_archives.copy()
            if failure == "missing":
                metadata.pop()
            elif failure == "duplicate":
                metadata.append(metadata[0])
            elif failure == "expired":
                metadata[1]["expired"] = True
            elif failure == "metadata-size":
                metadata[1]["size_in_bytes"] = len(oversized)
            elif failure == "archive-size":
                archives[1] = oversized
            elif failure == "digest":
                metadata[1]["digest"] = images.sha256(b"other archive")
            elif failure == "member":
                archives[1] = receipt_zip("wrong.json")
            elif failure == "member-size":
                archives[1] = receipt_zip("control-api.json", oversized, compression=zipfile.ZIP_DEFLATED)
            elif failure == "compression":
                archives[1] = receipt_zip("control-api.json", compression=zipfile.ZIP_BZIP2)
            elif failure in special_modes:
                archives[1] = receipt_zip("control-api.json", mode=special_modes[failure] | 0o644)
            elif failure == "transport":
                archives[1] = subprocess.CalledProcessError(1, "gh")
            if isinstance(archives[1], bytes) and archives[1] != expected_archives[1]:
                metadata[1]["digest"] = images.sha256(archives[1])

            pages = [{"artifacts": [{"name": "unrelated"}, *metadata[:1]]}, {"artifacts": metadata[1:]}]
            responses = [json.dumps(pages).encode(), *archives]
            with (self.subTest(failure=failure), tempfile.TemporaryDirectory() as directory,
                  patch.object(images, "catalog", return_value=[{"image": name} for name in names]),
                  patch.object(images, "monotonic", return_value=0),
                  patch.object(images, "sleep") as sleep,
                  patch.object(images.subprocess, "check_output", side_effect=responses) as gh,
                  redirect_stdout(io.StringIO())):
                records = Path(directory) / "records"
                if message:
                    with self.assertRaisesRegex(ValueError, message):
                        images.download_published_receipts(records, "123")
                    self.assertFalse(records.exists())
                else:
                    images.download_published_receipts(records, "123")
                    self.assertEqual({path.name: path.read_bytes() for path in records.iterdir()}, files)
                sleep.assert_not_called()
                self.assertEqual(gh.call_args_list[0], mock.call(list_command, stderr=subprocess.PIPE, timeout=10))
                expected_ids = {
                    "missing": [],
                    "duplicate": [],
                    "expired": [1],
                    "metadata-size": [1],
                }.get(failure, [1, 2])
                self.assertEqual(gh.call_args_list[1:], [
                    mock.call(["gh", "api", f"{api}/artifacts/{artifact_id}/zip"],
                              stderr=subprocess.PIPE, timeout=10)
                    for artifact_id in expected_ids
                ])

    def test_receipt_download_retries_transient_list_and_zip_failures_without_logging_redirects(self):
        archive = receipt_zip("portal.json")
        pages = json.dumps([{"artifacts": [receipt_metadata("portal", 1, archive)]}]).encode()
        redirect = b"https://storage.example.test/receipt.zip?sig=fictional-redirect"

        def http_failure(status):
            return subprocess.CalledProcessError(
                1, "gh", output=redirect, stderr=b"gh: " + redirect + f" (HTTP {status})".encode()
            )

        list_timeout = subprocess.TimeoutExpired("gh", 10, output=redirect, stderr=redirect)
        network_failure = subprocess.CalledProcessError(
            1, "gh", stderr=b'Get "' + redirect + b'": unexpected EOF'
        )
        for result, responses, delays, request_kinds, error_message in [
            ("recovered", [list_timeout, pages, http_failure(503), network_failure, archive],
             [0.5, 0.5, 1], ["list", "list", "zip", "zip", "zip"], None),
            ("zip-exhausted", [pages, http_failure(429), network_failure, http_failure(502)],
             [0.5, 1], ["list", "zip", "zip", "zip"], "after 3 attempt.*HTTP 502"),
            ("list-exhausted", [http_failure(503), list_timeout, http_failure(429)],
             [0.5, 1], ["list", "list", "list"], "artifact list.*after 3 attempt"),
            ("terminal", [pages, http_failure(403)], [], ["list", "zip"], "after 1 attempt.*HTTP 403"),
        ]:
            with (self.subTest(result=result), tempfile.TemporaryDirectory() as directory,
                  patch.object(images, "catalog", return_value=[{"image": "portal"}]),
                  patch.object(images, "monotonic", return_value=0),
                  patch.object(images, "sleep") as sleep,
                  patch.object(images.subprocess, "check_output", side_effect=responses) as gh,
                  redirect_stdout(io.StringIO()) as stdout, redirect_stderr(io.StringIO()) as stderr):
                records = Path(directory) / "records"
                error_text = ""
                if error_message:
                    with self.assertRaisesRegex(ValueError, error_message) as failure:
                        images.download_published_receipts(records, "123")
                    error_text = "".join(traceback.format_exception(failure.exception))
                    self.assertFalse(records.exists())
                else:
                    images.download_published_receipts(records, "123")
                    self.assertEqual((records / "portal.json").read_bytes(), b"{}")
                self.assertEqual(sleep.call_args_list, [mock.call(delay) for delay in delays])
                self.assertEqual(
                    ["list" if "/runs/" in call.args[0][-1] else "zip" for call in gh.call_args_list],
                    request_kinds,
                )
                self.assertTrue(all(call.kwargs["stderr"] == subprocess.PIPE for call in gh.call_args_list))
                self.assertNotIn(redirect.decode(), stdout.getvalue() + stderr.getvalue() + error_text)

    def test_receipt_download_shares_deadline_across_list_and_archives(self):
        names = ["portal", "control-api"]
        archives = [receipt_zip(f"{name}.json") for name in names]
        pages = json.dumps([{"artifacts": [
            receipt_metadata(name, artifact_id, archive)
            for artifact_id, (name, archive) in enumerate(zip(names, archives), start=1)
        ]}]).encode()
        for remaining_after_failure in (0, 0.25):
            elapsed = 0
            responses = iter([(3, pages), (8, archives[0])])

            def request(command, *, stderr, timeout):
                nonlocal elapsed
                response = next(responses, None)
                if response is None:
                    elapsed += timeout - remaining_after_failure
                    raise subprocess.TimeoutExpired(command, timeout)
                duration, output = response
                elapsed += duration
                return output

            with (self.subTest(remaining_after_failure=remaining_after_failure),
                  tempfile.TemporaryDirectory() as directory,
                  patch.object(images, "catalog", return_value=[{"image": name} for name in names]),
                  patch.object(images, "RECEIPT_DOWNLOAD_SECONDS", 12),
                  patch.object(images, "monotonic", side_effect=lambda: elapsed),
                  patch.object(images, "sleep") as sleep,
                  patch.object(images.subprocess, "check_output", side_effect=request) as gh):
                records = Path(directory) / "records"
                with self.assertRaisesRegex(ValueError, "deadline exhausted.*image-published-control-api"):
                    images.download_published_receipts(records, "123")
                self.assertEqual([call.kwargs["timeout"] for call in gh.call_args_list], [10, 9, 1])
                sleep.assert_not_called()
                self.assertFalse(records.exists())

    def test_receipt_download_bounds_the_member_read_independently_of_declared_size(self):
        archive = receipt_zip("portal.json")
        pages = json.dumps([{"artifacts": [receipt_metadata("portal", 1, archive)]}]).encode()
        limit = images.RECEIPT_MAX_BYTES
        stream = mock.MagicMock()
        stream.__enter__.return_value = stream
        stream.read.return_value = b"x" * (limit + 1)
        with (tempfile.TemporaryDirectory() as directory,
              patch.object(images, "catalog", return_value=[{"image": "portal"}]),
              patch.object(images, "monotonic", return_value=0),
              patch.object(images.subprocess, "check_output", side_effect=[pages, archive]),
              patch.object(zipfile.ZipFile, "open", return_value=stream)):
            records = Path(directory) / "records"
            with self.assertRaisesRegex(ValueError, "Decompressed member too large"):
                images.download_published_receipts(records, "123")
            stream.read.assert_called_once_with(limit + 1)
            self.assertFalse(records.exists())

    def test_manifest_requires_complete_verified_uniform_source_receipts(self):
        records = [{"image": r["image"], "commit": "a" * 40, "tree": "b" * 40,
                    "digest": "sha256:" + "1" * 64, "configDigest": "sha256:" + "2" * 64,
                    "verified": True, "pullReference": "ghcr.io/wasalx/" + r["image"] + "@sha256:" + "1" * 64}
                   for r in images.catalog()]
        self.assertEqual(len(images.assemble(records)["images"]), 21)
        pending = copy.deepcopy(records)
        addon_images = {"zammad", "workspace-configurator"}
        for index, row in enumerate(pending):
            if row["image"] in addon_images:
                pending[index] = {k: row[k] for k in ["image", "commit", "tree"]}
                pending[index]["status"] = "pending add-on source"
        manifest = images.assemble(pending)
        self.assertEqual(len(manifest["images"]), 19)
        self.assertEqual(set(manifest["pending"]), addon_images)
        self.assertFalse(manifest["publicationComplete"])
        pending[0] = {"image": "portal", "commit": "a" * 40, "tree": "b" * 40, "status": "pending add-on source"}
        with self.assertRaises(ValueError):
            images.assemble(pending)
        for bad in [records[:-1], records[:-1] + [records[0]]]:
            with self.assertRaises(ValueError):
                images.assemble(bad)
        for key, value in [("tree", "c" * 40), ("verified", False), ("configDigest", "unknown"), ("pullReference", "tag:main")]:
            bad = copy.deepcopy(records)
            bad[0][key] = value
            with self.subTest(key=key), self.assertRaises(ValueError):
                images.assemble(bad)

    def test_dockerfiles_require_verified_github_source_archives(self):
        tracked = subprocess.check_output(
            ["git", "ls-files", "-z", "--", ":(glob)**/Dockerfile*"],
            cwd=ROOT, timeout=10,
        ).decode().split("\0")
        dockerfiles = {row["dockerfile"] for row in images.catalog()}
        dockerfiles.update(path for path in tracked if path and not path.endswith(".dockerignore"))
        generated_archive = re.compile(
            r"https?://(?:github\.com/[^/\s]+/[^/\s]+/archive/|codeload\.github\.com/|"
            r"api\.github\.com/repos/[^/\s]+/[^/\s]+/(?:tarball|zipball)\b)", re.IGNORECASE,
        )
        for path in sorted(dockerfiles):
            with self.subTest(dockerfile=path):
                source = (ROOT / path).read_text(encoding="utf-8")
                self.assertIsNone(generated_archive.search(source),
                                  "Route generated archives through the bounded, verified downloader")
                self.assertNotRegex(source, r"(?im)^\s*ADD\s+[^\n]*https://[^\s]+\.git(?:#|\s)")
                for line in images.instructions(source):
                    if line.startswith("RUN sh /usr/local/bin/fetch-source-archive"):
                        self.assertRegex(" ".join(line.split()),
                                         r"^RUN sh /usr/local/bin/fetch-source-archive "
                                         r"(?:[\w.-]+/[\w.-]+|\"\$WASALX_ADDON_REPOSITORY\") "
                                         r"(?:[a-f0-9]{40}|\"\$WASALX_ADDON_COMMIT\") "
                                         r"(?:[a-f0-9]{64}|\"\$WASALX_ADDON_TARBALL_SHA256\") /\S+(?: \S+)?$")
                        self.assertIn("COPY infra/docker/fetch-source-archive.sh ", source)

    def test_source_archive_download_retries_once_before_verifying_extraction(self):
        revision = "a" * 40
        repo_root = f"repo-{revision}"
        source_tar = io.BytesIO()
        with tarfile.open(fileobj=source_tar, mode="w") as archive:
            subtree = tarfile.TarInfo(f"{repo_root}/frontend")
            subtree.type = tarfile.DIRTYPE
            archive.addfile(subtree)
            contents = b"synthetic source\n"
            entry = tarfile.TarInfo(f"{subtree.name}/fixture")
            entry.size = len(contents)
            archive.addfile(entry, io.BytesIO(contents))
        raw = source_tar.getvalue()
        expected = images.sha256(raw).removeprefix("sha256:")
        with tempfile.TemporaryDirectory() as directory:
            root = Path(directory)
            payload = root / "source.tar.gz"
            payload.write_bytes(gzip.compress(raw, mtime=0))
            trace = root / "curl-args"
            curl = root / "curl"
            curl.write_text(
                '''#!/bin/sh
printf '%s\n' "$@" >> "$TRACE"
while [ "$1" != --output ]; do shift; done
cp "$PAYLOAD" "$2"
status=$(head -n 1 "$FETCH_STATUS_FILE")
tail -n +2 "$FETCH_STATUS_FILE" > "$FETCH_STATUS_FILE.next"
mv "$FETCH_STATUS_FILE.next" "$FETCH_STATUS_FILE"
exit "$status"
''',
                encoding="utf-8",
                newline="\n",
            )
            curl.chmod(0o755)
            for label, digest, statuses, failure in [
                ("ok", expected, ["0"], None),
                ("mismatch", "0" * 64, ["0"], "SHA-256 mismatch"),
                ("timeout", expected, ["28", "28"], "2x120s deadline"),
                ("recovered", expected, ["28", "0"], None),
            ]:
                with self.subTest(result=label):
                    dest = root / label
                    trace.unlink(missing_ok=True)
                    status_file = root / f"{label}-status"
                    status_file.write_text("\n".join(statuses) + "\n")
                    result = subprocess.run(
                        ["sh", str(ROOT / "infra/docker/fetch-source-archive.sh"),
                         "owner/repo", revision, digest, str(dest), "frontend"],
                        capture_output=True, text=True, timeout=10,
                        env={**os.environ, "PATH": str(root) + os.pathsep + os.environ["PATH"],
                             "TRACE": str(trace), "PAYLOAD": str(payload), "FETCH_STATUS_FILE": str(status_file)},
                    )
                    args = trace.read_text().splitlines()
                    self.assertEqual(args.count("--max-time"), len(statuses))
                    self.assertEqual(args.count("--retry"), len(statuses))
                    self.assertEqual(args[args.index("--max-time") + 1], "120")
                    self.assertEqual(args[args.index("--retry") + 1], "0")
                    if failure:
                        self.assertNotEqual(result.returncode, 0)
                        self.assertIn(failure, result.stderr)
                        self.assertIn(args[-1], result.stderr)
                        self.assertIn(revision, result.stderr)
                        self.assertFalse(dest.exists())
                    else:
                        self.assertEqual(result.returncode, 0, result.stderr)
                        self.assertEqual((dest / "fixture").read_bytes(), contents)

    def test_production_observability_source_versions_match_compose(self):
        services = mirrors.load_compose((ROOT / mirrors.COMPOSE).read_bytes())["services"]
        # Offline CI checks against the peeled upstream tag commits recorded at update time.
        sources = (
            ("otel", "otel-collector", "open-telemetry/opentelemetry-collector", "/src/collector-builder cmd/builder",
             {"0.166.0": "4b5ae43f8998fedf783b52917ff0ffb7cad1ed48"}),
            ("alertmanager", "alertmanager", "prometheus/alertmanager", "/src",
             {"0.35.1": "cc2a702d3833dcdb115465827b2820cdef8a0a38"}),
        )
        for image, service, repository, subdir, tag_commits in sources:
            with self.subTest(image=image):
                tag = services[service]["image"].split("@", 1)[0].rsplit(":", 1)[1]
                version = tag.removeprefix("v")
                dockerfile = (ROOT / f"Dockerfile.production-{image}").read_text(encoding="utf-8")
                self.assertIn(version, tag_commits, f"Record the peeled commit for {repository} v{version}")
                commit = tag_commits[version]
                archives = [
                    " ".join(line.split()) for line in images.instructions(dockerfile)
                    if line.startswith("RUN sh /usr/local/bin/fetch-source-archive ")
                ]
                self.assertEqual(len(archives), 1)
                self.assertRegex(archives[0],
                                 rf" {re.escape(repository)} {commit} [a-f0-9]{{64}} {re.escape(subdir)}$")
                if image == "otel":
                    self.assertIn(f"\n  version: {version}\n", dockerfile)
                    self.assertIn(f"\n  otelcol_version: {version}\n", dockerfile)
                    self.assertIn(f'org.opencontainers.image.version="{version}"', dockerfile)
                    components = re.findall(r"(?m)^\s*- gomod: \S+ v(\S+)$", dockerfile)
                    self.assertEqual(set(components), {version})
                else:
                    self.assertIn(f"/releases/download/v{version}/alertmanager-web-ui-{version}.tar.gz ", dockerfile)
                    self.assertIn(f"version.Version={version} ", dockerfile)
                    self.assertIn(f"version.Revision={commit} ", dockerfile)

    def test_go_module_transport_is_scoped_to_the_build(self):
        for image in ("alertmanager", "cloudflared", "otel", "prometheus"):
            with self.subTest(image=image):
                dockerfile = (ROOT / f"Dockerfile.production-{image}").read_text(encoding="utf-8")
                build, runtime = dockerfile.rsplit("\nFROM ", 1)
                if image == "prometheus":
                    self.assertNotIn("GODEBUG", build)
                else:
                    self.assertIn("ENV GODEBUG=http2client=0", build.splitlines())
                self.assertNotIn("GOSUMDB=off", build)
                self.assertNotIn("GODEBUG", runtime)

    def test_prometheus_retries_go_module_tls_timeouts_with_checksum_verification(self):
        dockerfile = (ROOT / "Dockerfile.production-prometheus").read_text(encoding="utf-8")
        self.assertNotRegex(dockerfile, r"\b(?:GOSUMDB|GONOSUMDB|GONOSUMCHECK|GOPRIVATE)\b|-insecure\b")
        self.assertRegex(dockerfile, r"(?m)^RUN --network=none .*\bgo build\b")
        fetch = next(line.removeprefix("RUN ") for line in dockerfile.replace("\\\n", " ").splitlines()
                     if line.startswith("RUN ") and "go get " in line)
        fixture = r"""
recovered=0
go() {
    printf '%s\n' "$1" >> "$trace"
    [ "$1" = "$operation" ] || return 0
    case "$scenario" in
        temporary) [ "$recovered" = 0 ] || return 0 ;;
        checksum) printf '%s\n' 'checksum mismatch' >&2 ;;
    esac
    printf '%s\n' 'net/http: TLS handshake timeout' >&2
    return 7
}
sleep() { printf 'sleep %s\n' "$1" >> "$trace"; recovered=1; }
"""
        cases = [
            ("temporary", "get", 0, ["get", "sleep 1", "get", "list"]),
            ("exhausted", "list", 7, ["get", "list", "sleep 1", "get", "list", "sleep 2", "get", "list"]),
            ("checksum", "list", 7, ["get", "list"]),
        ]
        for scenario, operation, status, calls in cases:
            with self.subTest(scenario=scenario), tempfile.TemporaryDirectory() as directory:
                trace = Path(directory) / "calls"
                result = subprocess.run(
                    ["sh", "-c", fixture + fetch], capture_output=True, text=True, timeout=10,
                    env={**os.environ, "TARGETOS": "linux", "TARGETARCH": "amd64", "trace": str(trace),
                         "scenario": scenario, "operation": operation},
                )
                self.assertEqual(result.returncode, status, result.stderr)
                self.assertEqual(trace.read_text().splitlines(), calls)

    def test_registry_cache_roles_are_disjoint(self):
        self.assertEqual(len(images.CACHED_IMAGES), 13)
        self.assertIn("foundation-keycloak", images.CACHED_IMAGES)
        self.assertLessEqual(images.CACHED_IMAGES, {row["image"] for row in images.catalog()})
        main = {
            "GITHUB_EVENT_NAME": "push",
            "GITHUB_REF": "refs/heads/main",
            "GITHUB_REPOSITORY": images.REPOSITORY,
        }
        ref = "type=registry,ref=ghcr.io/wasalx/buildcache:"
        with mock.patch.dict(os.environ, main, clear=True):
            for image in ("foundation-keycloak", "production-prometheus", "production-alertmanager"):
                self.assertEqual(images.cache_options(image, "write"), ["--cache-to", ref + image + ",mode=max,ignore-error=true"])
                self.assertEqual(images.cache_options(image, "read-write"), [
                    "--cache-from", ref + image,
                    "--cache-to", ref + image + ",mode=max,ignore-error=true",
                ])
            self.assertEqual(images.cache_options("portal", "off"), [])
            self.assertEqual(images.cache_options("postgres", "write"), [])
            with self.assertRaises(ValueError):
                images.cache_options("portal", "read")
        for event in ("pull_request", "merge_group", "schedule", "workflow_dispatch"):
            environment = {**main, "GITHUB_EVENT_NAME": event}
            with self.subTest(event=event), mock.patch.dict(os.environ, environment, clear=True):
                for image in ("foundation-keycloak", "production-prometheus", "production-alertmanager"):
                    self.assertEqual(images.cache_options(image, "read"), ["--cache-from", ref + image])
                self.assertEqual(images.cache_options("foundation-postgres", "read"), [])
                with self.assertRaises(ValueError):
                    images.cache_options("portal", "write")
        for environment in (
            {**main, "GITHUB_REF": "refs/heads/feature"},
            {**main, "GITHUB_REPOSITORY": "example/wasalx-platform"},
            {**main, "GITHUB_EVENT_NAME": "issues"},
        ):
            with mock.patch.dict(os.environ, environment, clear=True):
                for mode in ("read", "write"):
                    with self.subTest(environment=environment, mode=mode), self.assertRaises(ValueError):
                        images.cache_options("portal", mode)

    def test_branch_workflow_cache_argument_is_accepted_by_cli_parser(self):
        workflow = (ROOT / ".github/workflows/branch-image.yml").read_text(
            encoding="utf-8"
        )
        match = re.search(
            r'python3 scripts/release/images-by-digest\.py '
            r'(?P<args>build --cache (?P<cache>\S+) --image "\$IMAGE" '
            r'--output "records/\$IMAGE\.json")',
            workflow,
        )
        self.assertIsNotNone(match)
        parsed = images.parse_args(shlex.split(match.group("args")))
        self.assertEqual(parsed.command, "build")
        self.assertEqual(parsed.cache, match.group("cache"))

    def test_docker_pull_retries_only_the_pull(self):
        command = ("docker", "pull", "--platform", "linux/amd64", "base")
        failure = subprocess.CalledProcessError(1, command, stderr=b"received unexpected HTTP status: 503 Service Unavailable")
        with (patch.object(subprocess, "run", side_effect=failure) as run,
              patch("time.sleep") as sleep, redirect_stderr(io.StringIO()), self.assertRaises(subprocess.CalledProcessError)):
            images.pull("base")
        self.assertEqual([call.args[0] for call in run.call_args_list], [command] * 3)
        self.assertEqual(sleep.call_args_list, [mock.call(1), mock.call(2)])

    def test_mirrored_base_inspection_loads_the_exact_dockerfile_pin_through_buildkit(self):
        digest = "a" * 64
        reference = f"cgr.dev/chainguard/wolfi-base:latest@sha256:{digest}"
        tag = f"wasalx/inspection-base:{digest}"
        base = {"Config": {"Env": ["BASE=1"]}, "RootFS": {"Layers": ["sha256:" + "b" * 64]}}

        def build(*args, **kwargs):
            self.assertEqual(args[:-1], (
                "docker", "buildx", "build", "--progress=plain", "--platform", "linux/amd64",
                "--load", "--provenance=false", "--sbom=false", "--tag", tag,
            ))
            self.assertEqual((Path(args[-1]) / "Dockerfile").read_text(), f"FROM {reference}\n")

        with (tempfile.TemporaryDirectory() as directory,
              patch.object(images, "registry_output", side_effect=build) as registry,
              patch.object(images, "run", return_value=json.dumps([base])) as inspect,
              patch.object(images, "pull") as pull):
            self.assertEqual(images.inspect_base(reference, directory), base)
        registry.assert_called_once()
        inspect.assert_called_once_with("docker", "image", "inspect", tag)
        pull.assert_not_called()

    def test_registry_transport_recovers_without_changing_command_or_output(self):
        command = ("docker", "push", "image")
        failures = [
            b"unexpected status from HEAD request to https://registry.example.test/v2/images: 503 Service Unavailable",
            b'Get "https://registry.example.test/v2/": read tcp 127.0.0.1:443: read: connection reset by peer',
        ]
        results = [subprocess.CalledProcessError(1, command, stderr=reason) for reason in failures]
        results.append(subprocess.CompletedProcess(command, 0, stdout=b"published"))
        with (patch.object(subprocess, "run", side_effect=results) as run,
              patch("time.sleep") as sleep, redirect_stderr(io.StringIO()) as logs):
            self.assertEqual(images.registry_output(*command), b"published")
        self.assertEqual([call.args[0] for call in run.call_args_list], [command] * 3)
        self.assertEqual(sleep.call_args_list, [mock.call(10), mock.call(20)])
        self.assertEqual(logs.getvalue().count("Transient registry transport failure"), 2)

    def test_build_progress_is_visible_before_the_command_times_out(self):
        command = ("docker", "buildx", "build")
        line = "#7 [build 3/4] RUN compile\n"
        visible = Event()

        class ProgressLog(io.StringIO):
            def flush(self):
                if self.getvalue() == line:
                    visible.set()

        def timed_out(args, *, check, stdout, stderr, timeout):
            self.assertEqual(args, command)
            self.assertTrue(check)
            self.assertIsNone(stdout)
            stderr.write(line.encode())
            stderr.flush()
            self.assertTrue(visible.wait(5), "progress must flush while the command is still running")
            raise subprocess.TimeoutExpired(args, timeout)

        with (patch.object(subprocess, "run", side_effect=timed_out),
              redirect_stderr(ProgressLog()) as logs,
              self.assertRaises(subprocess.TimeoutExpired) as raised):
            images.registry_output(*command, timeout=20, delays=(), capture_stdout=False, stream_stderr=True)
        self.assertEqual(raised.exception.timeout, 20)
        self.assertEqual(raised.exception.stderr, line.encode())
        self.assertEqual(logs.getvalue(), line)

    def test_registry_retry_shares_its_budget_across_attempts_and_backoff(self):
        command = ("cosign", "sign", "image")
        failure = subprocess.CalledProcessError(
            1, command, stderr=b"identity token request to provider github-actions failed with status 503"
        )
        with (
            patch.object(subprocess, "run", side_effect=failure) as run,
            patch("time.monotonic", side_effect=[100, 100, 112, 122, 125]),
            patch("time.sleep") as sleep,
            redirect_stderr(io.StringIO()),
            self.assertRaises(subprocess.CalledProcessError) as raised,
        ):
            images.registry_output(*command, timeout=20, budget=40, retry_actions_oidc=True)
        self.assertIs(raised.exception, failure)
        self.assertEqual([call.kwargs["timeout"] for call in run.call_args_list], [20, 18])
        sleep.assert_called_once_with(10)

    def test_registry_retry_does_not_start_a_command_after_its_budget_expires(self):
        command = ("docker", "buildx", "build")
        with (
            patch("time.monotonic", side_effect=[100, 105]),
            patch.object(subprocess, "run") as run,
            patch("time.sleep") as sleep,
            self.assertRaises(subprocess.TimeoutExpired) as raised,
        ):
            images.registry_output(*command, budget=5)
        self.assertEqual(raised.exception.cmd, command)
        self.assertEqual(raised.exception.timeout, 5)
        run.assert_not_called()
        sleep.assert_not_called()

    def test_registry_failures_without_a_transient_cause_stop_immediately(self):
        cases = [
            (("docker", "buildx", "build"), b"unexpected HTTP status: 503\nERROR: failed to solve: exit code: 1"),
            (("docker", "push"), b"unauthorized: unexpected HTTP status: 503"),
            (("docker", "push"), b"unexpected HTTP status: 401\nproxy body: unexpected HTTP status: 503"),
            (("docker", "push"), b"unexpected HTTP status: 401 Unauthorized"),
            (("cosign", "sign"), b"error: certificate identity mismatch"),
            (("cosign", "verify"), b"error: no matching signatures"),
            (("cosign", "attest"), b"error: invalid provenance"),
            (("cosign", "verify-attestation"), b"error: no matching attestations"),
            (("docker", "pull"), b"unknown blob"),
            (("docker", "pull"), b"error: digest mismatch"),
            (("docker", "pull"), b"x509: certificate signed by unknown authority"),
            (("docker", "pull"), b""),
        ]
        for command, reason in cases:
            failure = subprocess.CalledProcessError(1, command, stderr=reason)
            with (self.subTest(command=command, reason=reason), patch.object(subprocess, "run", side_effect=failure) as run,
                  patch("time.sleep") as sleep, redirect_stderr(io.StringIO()), self.assertRaises(subprocess.CalledProcessError)):
                images.registry_output(*command)
            run.assert_called_once()
            sleep.assert_not_called()

    def test_main_image_build_retries_only_transient_go_module_proxy_errors(self):
        proxy = "https://proxy.golang.org/example.org/mod/@v/v1.0.0.zip"
        stream = f'read "{proxy}": stream error: stream ID 91; INTERNAL_ERROR; received from peer'
        unavailable = f"reading {proxy}: 503 Service Unavailable"
        cases = (
            (stream, 1, True),
            (unavailable, 1, True),
            (stream, 3, False),
            (unavailable, 3, False),
            (f"reading {proxy}: 403 Forbidden", 1, False),
            (unavailable.replace("proxy.golang.org", "other.example.test"), 1, False),
            (unavailable + "\n#19 269.0 verifying example.org/mod: checksum mismatch", 1, False),
        )
        image = "production-prometheus"
        commit, tree = "a" * 40, "b" * 40
        env = {"GITHUB_EVENT_NAME": "push", "GITHUB_REF": "refs/heads/main",
               "GITHUB_REPOSITORY": images.REPOSITORY}
        for cause, failures, recovered in cases:
            builds = []

            def execute(args, **kwargs):
                if args[0] == "git":
                    with tarfile.open(args[5].removeprefix("--output="), "w") as archive:
                        dockerfile = "Dockerfile." + image
                        archive.add(ROOT / dockerfile, arcname=dockerfile)
                else:
                    self.assertEqual(args[:3], ("docker", "buildx", "build"))
                    if "type=cacheonly" in args:
                        self.assertEqual(kwargs["timeout"], 120)
                        return subprocess.CompletedProcess(args, 0)
                    self.assertEqual(kwargs["timeout"], 420)
                    builds.append(args)
                    if len(builds) <= failures:
                        command = 'process "/bin/sh -c go list" did not complete successfully: exit code: 1\n'
                        stderr = (f"#19 269.0 example.org/mod@v1.0.0: {cause}\n"
                                  f"#19 ERROR: {command}"
                                  "  | case \"$output\" in *'checksum mismatch'*) exit 1 ;;\n"
                                  f"ERROR: failed to solve: {command}")
                        kwargs["stderr"].write(stderr.encode())
                        raise subprocess.CalledProcessError(1, args)
                return subprocess.CompletedProcess(args, 0)

            with (self.subTest(cause=cause, recovered=recovered), tempfile.TemporaryDirectory() as directory,
                  patch.dict(os.environ, env, clear=True), patch.object(images, "coordinates", return_value=(commit, tree)),
                  patch.object(images, "run", return_value="1794938086"), patch.object(images, "inspect_image", return_value={}),
                  patch.object(subprocess, "run", side_effect=execute), patch("time.sleep") as sleep,
                  patch("time.monotonic", return_value=100), redirect_stderr(io.StringIO())):
                path = Path(directory) / "receipt.json"
                if recovered:
                    images.build(image, path, cache="write")
                    self.assertEqual(json.loads(path.read_text())["status"], "built")
                else:
                    with self.assertRaises(subprocess.CalledProcessError):
                        images.build(image, path, cache="write")
                    self.assertFalse(path.exists())
                self.assertEqual(builds, [builds[0]] * (failures + int(recovered)))
                self.assertEqual(sleep.call_args_list, [mock.call(delay) for delay in (10, 20)[:len(builds) - 1]])

    def test_main_image_build_publishes_when_cache_export_stalls(self):
        image = "production-prometheus"
        commit, tree = "a" * 40, "b" * 40
        env = {"GITHUB_EVENT_NAME": "push", "GITHUB_REF": "refs/heads/main",
               "GITHUB_REPOSITORY": images.REPOSITORY}
        cache_export = subprocess.TimeoutExpired(("docker", "buildx", "build"), 120, stderr=b"broken pipe")
        calls = []

        def export(*args, **kwargs):
            calls.append((args, kwargs))
            if "type=cacheonly" in args:
                raise cache_export

        def archive(args, **kwargs):
            with tarfile.open(args[5].removeprefix("--output="), "w") as output:
                output.add(ROOT / f"Dockerfile.{image}", arcname=f"Dockerfile.{image}")
            return subprocess.CompletedProcess(args, 0)

        with (self.subTest(image=image), tempfile.TemporaryDirectory() as directory,
              patch.dict(os.environ, env, clear=True), patch.object(images, "coordinates", return_value=(commit, tree)),
              patch.object(images, "run", return_value="1794938086"), patch.object(images, "inspect_image", return_value={}),
              patch.object(images, "registry_output", side_effect=export),
              patch.object(subprocess, "run", side_effect=archive), redirect_stderr(io.StringIO()) as logs):
            path = Path(directory) / "receipt.json"
            images.build(image, path, cache="write")
            self.assertEqual(json.loads(path.read_text())["status"], "built")
            self.assertEqual(len(calls), 2)
            self.assertNotIn("--cache-to", calls[0][0])
            self.assertIn("--cache-to", calls[1][0])
            self.assertEqual(calls[1][1]["timeout"], 120)
            self.assertIn("cache export failed and was ignored", logs.getvalue())

    def test_publication_verification_retries_missing_cosign_artifacts(self):
        reference = "ghcr.io/wasalx/portal@sha256:" + "1" * 64
        common = ("--certificate-identity", images.MAIN_PUBLISHER,
                  "--certificate-oidc-issuer", "https://token.actions.githubusercontent.com")
        verify = ("cosign", "verify", *common, reference)
        attest = ("cosign", "verify-attestation", *common, "--type", "slsaprovenance", reference)
        missing_bundle = "no valid bundles exist in registry"
        only_image_signature = (
            "none of the attestations matched the predicate type: slsaprovenance, "
            "found: https://sigstore.dev/cosign/sign/v1"
        )
        for command, reason in (
            (verify, missing_bundle),
            (attest, missing_bundle),
            (verify, "no signatures found"),
            (attest, "no attestations found"),
            (attest, "no matching attestations: "),
            (attest, only_image_signature),
        ):
            diagnostic = f"Error: {reason}\nerror during command execution: {reason}\n".encode()
            commands = [verify, attest]
            failed_attempt = commands.index(command)
            results = [subprocess.CompletedProcess(args, 0, stdout=b"") for args in commands]
            results.insert(failed_attempt, subprocess.CalledProcessError(1, command, stderr=diagnostic))
            commands.insert(failed_attempt, command)
            with (self.subTest(action=command[1], reason=reason),
                  patch.object(subprocess, "run", side_effect=results) as run,
                  patch("time.monotonic", return_value=100),
                  patch("time.sleep") as sleep, redirect_stderr(io.StringIO()) as logs):
                images.verify_signatures(reference, retry_missing_bundle=True)
                self.assertEqual([call.args[0] for call in run.call_args_list], commands)
                self.assertEqual([call.kwargs["timeout"] for call in run.call_args_list],
                                 [20 if args == attest else None for args in commands])
                sleep.assert_called_once_with(10)
                self.assertIn("retrying in 10 seconds", logs.getvalue())

    def test_verification_failure_identifies_the_image_and_expected_signer(self):
        reference = "ghcr.io/wasalx/portal@sha256:" + "1" * 64
        missing = "no valid bundles exist in registry"
        only_image_signature = (
            "none of the attestations matched the predicate type: slsaprovenance, "
            "found: https://sigstore.dev/cosign/sign/v1"
        )
        sign = "https://sigstore.dev/cosign/sign/v1"
        duplicate = f"{only_image_signature},{sign}"
        for action, reason, retry_missing_bundle, delays in [
            ("verify", missing, True, [10, 20]),
            ("verify", missing, False, []),
            ("verify", "certificate identity mismatch", True, []),
            ("verify", "no signatures found", False, []),
            ("verify-attestation", "no attestations found", False, []),
            ("verify", "no matching signatures", True, []),
            ("verify-attestation", "no matching attestations", True, []),
            ("verify-attestation", "no matching attestations:", True, [10, 20]),
            ("verify-attestation", only_image_signature, True, [10, 20]),
            ("verify-attestation", f"{duplicate},{sign}", True, [10, 20]),
            ("verify-attestation", duplicate, False, []),
            ("verify", duplicate, True, []),
            ("verify-attestation", duplicate + ",", True, []),
            ("verify-attestation", duplicate + "/extra", True, []),
            ("verify-attestation", f"{only_image_signature}, {sign}", True, []),
            ("verify-attestation", f"{only_image_signature},,{sign}", True, []),
            ("verify-attestation", f"{only_image_signature},custom,{sign}", True, []),
            ("verify-attestation", "signature verification failed\nError: " + duplicate, True, []),
            ("verify-attestation", duplicate + "\nError: certificate identity mismatch", True, []),
            ("verify-attestation", "no matching attestations:", False, []),
            ("verify-attestation", only_image_signature, False, []),
            ("verify", "no matching attestations:", True, []),
            ("verify-attestation", "no matching attestations: certificate identity mismatch", True, []),
            ("verify-attestation", "certificate identity mismatch\nError: no matching attestations:", True, []),
            ("verify-attestation", only_image_signature.replace("https://sigstore.dev/cosign/sign/v1", "custom"), True, []),
        ]:
            diagnostic = f"Error: {reason}\n".encode()
            failure = subprocess.CalledProcessError(1, ("cosign", action), stderr=diagnostic)
            attempts = len(delays) + 1
            results = [failure] * attempts
            expected_actions = [action] * attempts
            if action == "verify-attestation":
                results.insert(0, subprocess.CompletedProcess(("cosign", "verify"), 0, stdout=b""))
                expected_actions.insert(0, "verify")
            with (self.subTest(action=action, reason=reason, retry_missing_bundle=retry_missing_bundle),
                  patch.object(subprocess, "run", side_effect=results) as run,
                  patch("time.monotonic", return_value=100),
                  patch("time.sleep") as sleep, redirect_stderr(io.StringIO()) as logs):
                with self.assertRaises(RuntimeError) as raised:
                    images.verify_signatures(reference, retry_missing_bundle=retry_missing_bundle)
                self.assertIn(reference, str(raised.exception))
                self.assertIn(images.MAIN_PUBLISHER, str(raised.exception))
                self.assertIn(reason.splitlines()[-1], str(raised.exception))
                self.assertIn(reason, logs.getvalue())
                self.assertIn(f"Cosign {action} failed", str(raised.exception))
                self.assertEqual([call.args[0][1] for call in run.call_args_list], expected_actions)
                self.assertEqual(sleep.call_args_list, [mock.call(delay) for delay in delays])

    def test_signature_only_list_requires_the_exact_slsa_lookup_and_diagnostic(self):
        found = ("Error: none of the attestations matched the predicate type: slsaprovenance, "
                 "found: https://sigstore.dev/cosign/sign/v1,https://sigstore.dev/cosign/sign/v1")
        for predicate, reason in (
            ("custom", found),
            ("slsaprovenance", found + " "),
            ("slsaprovenance", found + ",unexpected HTTP status: 503"),
        ):
            command = ("cosign", "verify-attestation", "--type", predicate, "example.test/image@sha256:" + "1" * 64)
            failure = subprocess.CalledProcessError(1, command, stderr=(reason + "\n").encode())
            with (self.subTest(predicate=predicate, reason=reason), patch.object(subprocess, "run", side_effect=failure) as run,
                  patch("time.sleep") as sleep, redirect_stderr(io.StringIO())):
                with self.assertRaises(subprocess.CalledProcessError):
                    images.registry_output(*command, retry_missing_bundle=True)
                run.assert_called_once()
                sleep.assert_not_called()

    def test_publication_retries_push_blob_and_exact_digest_read_back_failures(self):
        commit, tree, digest = "a" * 40, "b" * 40, "sha256:" + "1" * 64
        inspection = {"configDigest": "sha256:" + "2" * 64, "addonLicenses": {}}
        manifest = json.dumps({"mediaType": "application/vnd.oci.image.manifest.v1+json",
                               "config": {"digest": inspection["configDigest"]}}).encode()
        env = {"GITHUB_EVENT_NAME": "push", "GITHUB_REF": "refs/heads/main", "GITHUB_WORKFLOW_SHA": commit,
               "GITHUB_RUN_ID": "1", "GITHUB_RUN_ATTEMPT": "1"}
        reference = f"ghcr.io/wasalx/zammad-nginx:{commit}"
        receipt = {"image": "zammad-nginx", "reference": reference, "commit": commit, "tree": tree,
                   "status": "built", "inspection": inspection, "sourceArchiveDigest": "",
                   "addonSource": None, "dockerfileDigest": ""}
        command = ("docker", "push", reference)
        diagnostic = b"sha256:" + b"3" * 64 + b" HTTP/1.1 404 Not Found"
        failure = subprocess.CalledProcessError(1, command, output=diagnostic + b"\n", stderr=b"unknown blob\n")
        inspect = ("docker", "buildx", "imagetools", "inspect", "--raw", f"ghcr.io/wasalx/zammad-nginx@{digest}")
        missing_diagnostic = (f"ERROR: httpReadSeeker: failed open: content at "
                              f"https://ghcr.io/v2/wasalx/zammad-nginx/manifests/{digest} not found: not found\n").encode()
        missing = subprocess.CalledProcessError(1, inspect, stderr=missing_diagnostic)
        missing_reference = subprocess.CalledProcessError(
            1, inspect, stderr=f"ERROR: {inspect[-1]}: not found\n".encode())
        wrong_digest = subprocess.CalledProcessError(
            1, inspect, stderr=missing_diagnostic.replace(digest.encode(), b"sha256:" + b"9" * 64))
        unavailable = subprocess.CalledProcessError(1, inspect, stderr=b"unexpected HTTP status: 503")
        pushed = subprocess.CompletedProcess(command, 0, stdout=f"digest: {digest}".encode())
        inspected = subprocess.CompletedProcess(inspect, 0, stdout=manifest)
        signing = [subprocess.CompletedProcess((), 0, stdout=b"")] * 2
        cases = [
            ("push recovers", [failure, pushed, inspected, *signing], 2, 1, [10], True),
            ("push exhausted", [failure] * 3, 3, 0, [10, 20], False),
            ("manifest becomes visible", [pushed, missing, inspected, *signing], 1, 2, [10], True),
            ("digest becomes visible", [pushed, missing_reference, inspected, *signing], 1, 2, [10], True),
            ("digest remains missing", [pushed, missing_reference, missing_reference, missing_reference], 1, 3, [10, 20], False),
            ("read-back 503 recovers", [pushed, unavailable, inspected, *signing], 1, 2, [10], True),
            ("read-back timeout recovers",
             [pushed, subprocess.TimeoutExpired(inspect, 20), inspected, *signing], 1, 2, [10], True),
            ("different digest fails immediately", [pushed, wrong_digest], 1, 1, [], False),
        ]
        for name, results, push_count, inspect_count, delays, published in cases:
            with (self.subTest(name=name), tempfile.TemporaryDirectory() as directory,
                  patch.dict(os.environ, env, clear=True), patch.object(images, "coordinates", return_value=(commit, tree)),
                  patch.object(images, "pull") as pull, patch.object(images, "inspect_image", return_value=inspection),
                  patch.object(subprocess, "run", side_effect=results) as run,
                  mock_cosign_start(lambda args, stdout, stderr: FakeCosign(args, stdout, advance=None)),
                  patch("time.sleep") as sleep, redirect_stderr(io.StringIO()) as logs):
                path = Path(directory) / "receipt.json"
                images.write(path, receipt)
                if published:
                    images.publish(path)
                    record = json.loads(path.read_text())
                    self.assertEqual((record["digest"], record["status"]), (digest, "published"))
                    self.assertTrue(record["verified"])
                else:
                    with self.assertRaises(subprocess.CalledProcessError) as raised:
                        images.publish(path)
                    self.assertIs(raised.exception, results[push_count + inspect_count - 1])
                    self.assertEqual(json.loads(path.read_text()), receipt)
                    self.assertFalse(path.with_suffix(".json.predicate.json").exists())
                    self.assertEqual(run.call_count, push_count + inspect_count)
                commands = [call.args[0] for call in run.call_args_list]
                self.assertEqual(commands[:push_count], [command] * push_count)
                read_back = mock.call(inspect, check=True, stdout=subprocess.PIPE, stderr=subprocess.PIPE, timeout=20)
                self.assertEqual(run.call_args_list[push_count:push_count + inspect_count], [read_back] * inspect_count)
                self.assertEqual(
                    logs.getvalue().count("Published image manifest is not yet visible; retrying"),
                    results[:-1].count(missing) + results[:-1].count(missing_reference),
                )
                self.assertEqual(sleep.call_args_list, [mock.call(delay) for delay in delays])
                push_failures = results.count(failure)
                for attempt in range(1, push_failures + 1):
                    self.assertIn(f"Image push attempt {attempt}/3 failed.", logs.getvalue())
                self.assertEqual(logs.getvalue().count(diagnostic.decode()), push_failures)
                self.assertEqual(logs.getvalue().count("unknown blob\n"), push_failures)

    def test_registry_retry_reuses_the_signed_bundle_for_each_predicate(self):
        commit, tree, digest = "a" * 40, "b" * 40, "sha256:" + "1" * 64
        reference = f"ghcr.io/wasalx/control-api@{digest}"
        inspection = {"configDigest": "sha256:" + "2" * 64, "addonLicenses": {}}
        manifest = json.dumps({"mediaType": "application/vnd.oci.image.manifest.v1+json",
                               "config": {"digest": inspection["configDigest"]}}).encode()
        env = {"GITHUB_EVENT_NAME": "push", "GITHUB_REF": "refs/heads/main", "GITHUB_WORKFLOW_SHA": commit,
               "GITHUB_RUN_ID": "1", "GITHUB_RUN_ATTEMPT": "1"}
        receipt = {"image": "control-api", "reference": f"ghcr.io/wasalx/control-api:{commit}",
                   "commit": commit, "tree": tree, "status": "built", "inspection": inspection,
                   "sourceArchiveDigest": "", "addonSource": None, "dockerfileDigest": ""}
        # The digest is recorded after the push, but the receipt must remain built and unverified.
        pending = {**receipt, "digest": digest, "configDigest": inspection["configDigest"],
                   "pullReference": reference, "workflow": images.MAIN_PUBLISHER,
                   "workflowSha": commit, "runId": "1", "runAttempt": "1"}
        common = ("--certificate-identity", images.MAIN_PUBLISHER,
                  "--certificate-oidc-issuer", "https://token.actions.githubusercontent.com")
        verify_image = ("cosign", "verify", *common, reference)
        verify_slsa = ("cosign", "verify-attestation", *common, "--type", "slsaprovenance", reference)
        for action, visibility, failures, read_delays, published in (
            ("sign", "immediate", 0, [], True),
            ("attest", "immediate", 0, [], True),
            ("sign", "duplicate", 1, [10], True),
            ("sign", "exhausted", 3, [10, 20], False),
            ("sign", "mixed", 1, [], False),
        ):
            now = 100
            signed, uploads, processes, checks = [], [], [], []
            bundles = {}

            def advance(seconds):
                nonlocal now
                now += seconds

            def start(args, stdout, stderr):
                self.assertEqual(args[-1], reference)
                if args[1] == "attach":
                    bundle = Path(args[4])
                    self.assertEqual(args[2:4], ("attestation", "--attestation"))
                    self.assertEqual(len(args), 6)
                    material = bundle.read_bytes()
                    self.assertEqual(material, bundles[bundle])
                    source = material.decode().split("-")[0]
                else:
                    source = args[1]
                    signed.append(source)
                    material = f"{source}-{len(signed)}".encode()
                    if "--bundle" in args:
                        self.assertIn("--upload=false" if source == "sign" else "--no-upload", args)
                        self.assertIn("--yes", args)
                        self.assertNotIn("--tlog-upload=false", args)
                        if source == "attest":
                            self.assertEqual(args[args.index("--type") + 1], "slsaprovenance")
                            self.assertEqual(args[args.index("--predicate") + 1], str(path) + ".predicate.json")
                        bundle = Path(args[args.index("--bundle") + 1])
                        bundles[bundle] = material
                        return FakeCosign(args, stdout, advance=advance, bundle=material,
                                          exit_after=5 if source == action else 0)
                    # The original command signs and pushes in the same process.
                if source == action:
                    uploads.append(material)
                stalled = source == action and len(uploads) == 1
                process = FakeCosign(args, stdout, advance=advance, exit_after=None if stalled else 0)
                if source == action:
                    processes.append(process)
                return process

            def execute(args, **kwargs):
                if args[:2] == ("docker", "push"):
                    return subprocess.CompletedProcess(args, 0, stdout=f"digest: {digest}".encode())
                if args[:3] == ("docker", "buildx", "imagetools"):
                    return subprocess.CompletedProcess(args, 0, stdout=manifest)
                self.assertEqual(json.loads(path.read_text()), pending, "both checks must pass before publication")
                checks.append(args)
                if args == verify_image:
                    self.assertLessEqual(now - 100, 60, "the upload retry must fit its original budget")
                else:
                    self.assertEqual(args, verify_slsa)
                    self.assertEqual(kwargs["timeout"], 20)
                    advance(20)
                    if checks.count(verify_slsa) <= failures:
                        # Each accepted write can leave a referrer, even when the first response was lost.
                        predicates = ["https://sigstore.dev/cosign/sign/v1"] * len(uploads)
                        if visibility == "mixed":
                            predicates[-1] = "https://example.test/other"
                        reason = ("none of the attestations matched the predicate type: slsaprovenance, "
                                  "found: " + ",".join(predicates))
                        diagnostic = f"Error: {reason}\nerror during command execution: {reason}\n".encode()
                        raise subprocess.CalledProcessError(1, args, stderr=diagnostic)
                return subprocess.CompletedProcess(args, 0, stdout=b"")

            with (self.subTest(action=action, visibility=visibility), tempfile.TemporaryDirectory() as directory,
                  patch.dict(os.environ, env, clear=True), patch.object(images, "coordinates", return_value=(commit, tree)),
                  patch.object(images, "pull") as pull, patch.object(images, "inspect_image", return_value=inspection),
                  patch.object(images, "verify_signatures", wraps=images.verify_signatures) as verify,
                  patch.object(images, "registry_output", wraps=images.registry_output) as registry,
                  patch.object(subprocess, "run", side_effect=execute),
                  mock_cosign_start(start), patch("time.sleep", side_effect=advance) as sleep,
                  patch("time.monotonic", side_effect=lambda: now), redirect_stderr(io.StringIO()) as logs):
                path = Path(directory) / "receipt.json"
                images.write(path, receipt)
                if published:
                    images.publish(path)
                    pull.assert_called_once_with(reference)
                    self.assertEqual(json.loads(path.read_text()), {**pending, "status": "published", "verified": True})
                else:
                    with self.assertRaisesRegex(RuntimeError, "Cosign verify-attestation failed"):
                        images.publish(path)
                    pull.assert_not_called()
                    self.assertEqual(json.loads(path.read_text()), pending)
                self.assertEqual(signed, ["sign", "attest"], "registry retries must not sign again")
                self.assertEqual(len(bundles), 2)
                self.assertFalse(any(bundle.exists() for bundle in bundles))
                self.assertEqual(uploads, [uploads[0]] * 2)
                self.assertEqual([p.events[0] for p in processes], [("wait", 23), ("wait", 28)])
                self.assertIn("registry write", logs.getvalue())
                self.assertNotIn(uploads[0].decode(), logs.getvalue())
                self.assertEqual(sleep.call_args_list, [mock.call(delay) for delay in [2, *read_delays]])
                verify.assert_called_once_with(reference, retry_missing_bundle=True)
                registry.assert_any_call(*verify_slsa, retry_missing_bundle=True, timeout=20, budget=90)
                self.assertEqual(checks, [verify_image] + [verify_slsa] * (1 + len(read_delays)))
                self.assertEqual(now - 100, 31 + 20 * (1 + len(read_delays)) + sum(read_delays))

    def test_bundle_creation_and_upload_share_one_retry_and_deadline(self):
        reference = "example.test/image@sha256:" + "1" * 64
        transient = {"returncode": 1, "lines": ["unexpected HTTP status: 503\n"]}
        denied = {"returncode": 1, "lines": ["denied: unexpected HTTP status: 503\n"]}
        for case, signing, attaching, failure, delays in (
            ("sign retries then attach fails", [transient, {}], [transient], subprocess.CalledProcessError, [2]),
            ("attach 503", [{}], [transient, {}], None, [2]),
            ("attach denied", [{}], [denied], subprocess.CalledProcessError, []),
            ("attach exhausted", [{}], [transient, transient], subprocess.CalledProcessError, [2]),
            ("sign exits on deadline", [{"exit_after": 28}], [{}], None, [2]),
            ("attach exec exceeds remainder", [{"exit_after": 27}],
             [{"exec_delay": 1.1, "exit_after": None}, {}], None, [2]),
            ("empty bundle", [{"bundle": b""}], [], RuntimeError, []),
            ("missing output after partial write", [transient, {"bundle": None}], [], FileNotFoundError, [2]),
        ):
            now = 100
            calls = []

            def advance(seconds):
                nonlocal now
                now += seconds

            def start(args, stdout, stderr):
                calls.append(args[1])
                if args[1] == "sign":
                    self.assertFalse(bundle.exists(), "a partial bundle must never be reused")
                    options = signing[calls.count("sign") - 1]
                else:
                    self.assertEqual(args, ("cosign", "attach", "attestation", "--attestation", str(bundle), reference))
                    options = attaching[calls.count("attach") - 1]
                return FakeCosign(args, stdout, advance=advance, **options)

            with (self.subTest(case=case), tempfile.TemporaryDirectory() as directory, mock_cosign_start(start),
                  patch("time.monotonic", side_effect=lambda: now), patch("time.sleep", side_effect=advance) as sleep,
                  redirect_stderr(io.StringIO()) as logs):
                bundle = Path(directory) / "sign.sigstore.json"

                def publish_bundle():
                    images.registry_output("cosign", "sign", "--yes", "--upload=false", reference,
                                           cosign_bundle=bundle, timeout=28, budget=60, delays=(2,), stack_dump_grace=1)

                if failure:
                    with self.assertRaises(failure):
                        publish_bundle()
                else:
                    publish_bundle()
                self.assertEqual(calls, ["sign"] * len(signing) + ["attach"] * len(attaching))
                self.assertEqual(sleep.call_args_list, [mock.call(delay) for delay in delays])
                self.assertEqual(logs.getvalue().count("Cosign retry started."), len(delays))
                self.assertLessEqual(now - 100, 60)

    def test_publication_recovers_from_signing_timeout_or_actions_oidc_5xx(self):
        commit, tree, digest = "a" * 40, "b" * 40, "sha256:" + "1" * 64
        inspection = {"configDigest": "sha256:" + "2" * 64, "addonLicenses": {}}
        manifest = json.dumps({"mediaType": "application/vnd.oci.image.manifest.v1+json",
                               "config": {"digest": inspection["configDigest"]}}).encode()
        env = {"GITHUB_EVENT_NAME": "push", "GITHUB_REF": "refs/heads/main", "GITHUB_WORKFLOW_SHA": commit,
               "GITHUB_RUN_ID": "1", "GITHUB_RUN_ATTEMPT": "1"}
        receipt = {"image": "control-api", "reference": f"ghcr.io/wasalx/control-api:{commit}",
                   "commit": commit, "tree": tree, "status": "built", "inspection": inspection,
                   "sourceArchiveDigest": "", "addonSource": None, "dockerfileDigest": ""}
        for action, status, failures, recovered in (
            ("sign", 503, 1, True), ("attest", 500, 1, True), ("sign", 503, 2, False),
            ("attest", 403, 1, False), ("sign", None, 1, True), ("attest", None, 2, False),
        ):
            calls = []
            processes = []
            now = 100

            def advance(seconds):
                nonlocal now
                now += seconds

            def execute(args, **kwargs):
                if args[:2] == ("docker", "push"):
                    output = f"digest: {digest}".encode()
                elif args[:3] == ("docker", "buildx", "imagetools"):
                    output = manifest
                else:
                    self.fail(f"{args[:2]} must run under the Cosign stack-dump deadline")
                return subprocess.CompletedProcess(args, 0, stdout=output)

            def start(args, stdout, stderr):
                self.assertIs(stderr, stdout)
                behaviour = {}
                if args[:2] == ("cosign", action):
                    calls.append(args)
                    if len(calls) <= failures:
                        if status is None:
                            behaviour = {"exit_after": None}
                        else:
                            behaviour = {"returncode": 1, "lines": [
                                "error during command execution: retrieving ID token: identity token request to provider "
                                f'github-actions failed with status {status}: "fixture response body"\n']}
                elif args[1] == "attach":
                    self.assertEqual(args[:3], ("cosign", "attach", "attestation"))
                else:
                    self.assertEqual(args[:2], ("cosign", "sign" if action == "attest" else "attest"))
                processes.append(FakeCosign(args, stdout, advance=advance, **behaviour))
                return processes[-1]

            with (self.subTest(action=action, status=status, recovered=recovered),
                  tempfile.TemporaryDirectory() as directory, patch.dict(os.environ, env, clear=True),
                  patch.object(images, "coordinates", return_value=(commit, tree)), patch.object(images, "pull"),
                  patch.object(images, "inspect_image", return_value=inspection),
                  patch.object(images, "verify_signatures") as verify, patch.object(subprocess, "run", side_effect=execute),
                  mock_cosign_start(start),
                  patch("time.sleep", side_effect=advance) as sleep,
                  patch("time.monotonic", side_effect=lambda: now),
                  redirect_stderr(io.StringIO()) as logs):
                path = Path(directory) / "receipt.json"
                images.write(path, receipt)
                if recovered:
                    images.publish(path)
                    verify.assert_called_once()
                    self.assertEqual(json.loads(path.read_text())["status"], "published")
                else:
                    error = subprocess.TimeoutExpired if status is None else subprocess.CalledProcessError
                    with self.assertRaises(error):
                        images.publish(path)
                    verify.assert_not_called()
                    self.assertEqual(json.loads(path.read_text())["status"], "built")
                self.assertEqual(calls, [calls[0]] * (failures + int(recovered)))
                for process in processes:
                    self.assertEqual(process.events[0], ("wait", 28), "Cosign gets the full 28 s before SIGQUIT")
                self.assertEqual(sleep.call_args_list, [mock.call(2)] * (len(calls) - 1))
                self.assertLessEqual(now - 100, 60)
                self.assertNotIn("fixture response body", logs.getvalue())

    def test_cosign_uses_normal_exit_and_full_output_during_signal_delivery(self):
        command = ("cosign", "sign", "--yes", "example.test/image@sha256:" + "1" * 64)
        progress = "Generating ephemeral keys...\n"
        for status, returncode, retry in ((403, 1, False), (403, 2, False), (503, 1, True), (None, 0, False)):
            now = 100

            def advance(seconds):
                nonlocal now
                now += seconds

            diagnostic = (
                f'identity token request to provider github-actions failed with status {status}: "fixture body"\n'
                if status is not None else "Signing complete\n"
            ).encode()

            def start(args, stdout, stderr):
                if popen.call_count == 1:
                    return FakeCosign(args, stdout, advance=advance, lines=[progress], returncode=returncode,
                                      exit_after=None, exit_during_signal=diagnostic)
                return FakeCosign(args, stdout, advance=advance)

            with (self.subTest(status=status, returncode=returncode),
                  mock_cosign_start(start) as popen,
                  patch("time.sleep", side_effect=advance) as sleep, patch("time.monotonic", side_effect=lambda: now),
                  redirect_stderr(io.StringIO()) as logs):
                limits = dict(timeout=28, budget=60, delays=(2,), retry_actions_oidc=True, stack_dump_grace=1)
                if retry or returncode == 0:
                    images.registry_output(*command, **limits)
                else:
                    with self.assertRaises(subprocess.CalledProcessError) as raised:
                        images.registry_output(*command, **limits)
                    self.assertEqual(raised.exception.returncode, returncode)
                    self.assertEqual(raised.exception.stderr, progress.encode() + diagnostic)
                self.assertEqual(popen.call_count, 1 + retry, "only the normal OIDC 5xx should retry")
                self.assertEqual(sleep.call_args_list, [mock.call(2)] if retry else [])
                self.assertNotIn("Cosign deadline phase", logs.getvalue())
                self.assertNotIn("fixture body", logs.getvalue())

    def test_cosign_deadline_reserves_time_for_retry_reaping_and_log_drain(self):
        command = ("cosign", "attest", "--yes", "example.test/image@sha256:" + "1" * 64)
        join_thread = Thread.join
        cases = (
            ("slow retry succeeds", (0.25,), 27.2, 2, None),
            ("late reap leaves no full retry", (2,), 27.2, 1, subprocess.TimeoutExpired),
            ("final reap and drain fit", (0.25, 0.125), None, 2, subprocess.TimeoutExpired),
            ("final reap exceeds cleanup window", (0.25, 2), None, 2, RuntimeError),
        )
        for name, reap_delays, retry_exit, attempts, failure in cases:
            now = 100
            processes = []
            drain_timeouts = []

            def advance(seconds):
                nonlocal now
                now += seconds

            def start(args, stdout, stderr):
                index = len(processes)
                if index < len(reap_delays):
                    process = FakeCosign(args, stdout, advance=advance, exit_after=None, reap_delay=reap_delays[index])
                else:
                    process = FakeCosign(args, stdout, advance=advance, exit_after=retry_exit)
                processes.append(process)
                return process

            def join(relay, timeout=None):
                if relay.name == "cosign-diagnostic":
                    return join_thread(relay, timeout)
                drain_timeouts.append(timeout)
                advance(0.125 if timeout is None else min(0.125, timeout))
                join_thread(relay)

            with (self.subTest(case=name), mock_cosign_start(start),
                  patch.object(Thread, "join", join), patch("time.sleep", side_effect=advance) as sleep,
                  patch("time.monotonic", side_effect=lambda: now), redirect_stderr(io.StringIO())):
                limits = dict(timeout=28, budget=60, delays=(2,), stack_dump_grace=1)
                if failure is None:
                    images.registry_output(*command, **limits)
                else:
                    with self.assertRaises(failure):
                        images.registry_output(*command, **limits)
                self.assertEqual(len(processes), attempts)
                self.assertLessEqual(now - 100, 60, "reaping and draining count against the command budget")
                self.assertEqual(len(drain_timeouts), attempts)
                self.assertTrue(all(timeout is not None for timeout in drain_timeouts), "log drain must be bounded")
                self.assertEqual(sleep.call_args_list, [mock.call(2)] * (attempts - 1))
                for process in processes:
                    self.assertEqual(process.events[0], ("wait", 28), "every launch gets a full attempt")
                    for index, event in enumerate(process.events):
                        if event[0] == "kill":
                            kind, timeout = process.events[index + 1]
                            self.assertEqual(kind, "wait")
                            self.assertIsNotNone(timeout, "reaping must be bounded")

    def test_cosign_publisher_notices_cannot_block_the_command(self):
        command = ("cosign", "attest", "--yes", "example.test/image@sha256:" + "1" * 64)
        wait_for_event = Event.wait
        for notice, behaviour in (
            ("Cosign deadline phase", {"exit_after": None}),
            ("Actions OIDC identity token request failed", {"returncode": 1, "lines": [
                "identity token request to provider github-actions failed with status 403: fixture body\n",
            ]}),
            ("retrying in", {"returncode": 1, "lines": ["HTTP/1.1 503\n"]}),
        ):
            now = 100
            calling_thread = current_thread()
            stalled, release = Event(), Event()
            workers = []

            def advance(seconds):
                nonlocal now
                now += seconds

            class StalledStderr(io.StringIO):
                def write(self, text):
                    if notice in text:
                        if current_thread() is calling_thread:
                            raise AssertionError(f"{notice} can block the publisher thread")
                        workers.append(current_thread())
                        stalled.set()
                        release.wait()
                    return super().write(text)

            def wait(event, timeout=None):
                if current_thread() is not calling_thread or timeout is None:
                    return wait_for_event(event, timeout)
                stalled.wait()
                advance(timeout)
                return False

            with (self.subTest(notice=notice), redirect_stderr(StalledStderr()) as log,
                  patch.object(Event, "wait", wait), patch("time.monotonic", side_effect=lambda: now),
                  patch("time.sleep", side_effect=advance) as sleep,
                  mock_cosign_start(lambda args, stdout, stderr: FakeCosign(
                      args, stdout, advance=advance, **behaviour,
                  )) as popen):
                try:
                    with self.assertRaisesRegex(RuntimeError, "Cosign .*command budget"):
                        images.registry_output(*command, timeout=28, budget=60, delays=(2,),
                                               retry_actions_oidc=True, stack_dump_grace=1)
                    self.assertTrue(stalled.is_set())
                    self.assertLessEqual(now - 100, 60)
                    popen.assert_called_once()
                    sleep.assert_not_called()
                    self.assertNotIn("fixture body", log.getvalue())
                finally:
                    release.set()
                    for worker in workers:
                        worker.join()

    def test_cosign_rechecks_retry_budget_after_the_retry_notice(self):
        command = ("cosign", "attest", "--yes", "example.test/image@sha256:" + "1" * 64)
        now = 100

        def advance(seconds):
            nonlocal now
            now += seconds

        class SlowRetryNotice(io.StringIO):
            def write(self, text):
                if "retrying in" in text:
                    advance(0.75)
                return super().write(text)

        with (redirect_stderr(SlowRetryNotice()) as log, patch("time.monotonic", side_effect=lambda: now),
              patch("time.sleep", side_effect=advance) as sleep,
              mock_cosign_start(lambda args, stdout, stderr: FakeCosign(
                  args, stdout, advance=advance, exit_after=None,
              )) as popen):
            with self.assertRaises(subprocess.TimeoutExpired):
                images.registry_output(*command, timeout=28, budget=60, delays=(2,), stack_dump_grace=1)
            popen.assert_called_once()
            sleep.assert_not_called()
            self.assertIn("if the command budget permits", log.getvalue())
            self.assertIn("Cosign retry abandoned", log.getvalue())
            self.assertNotIn("Cosign retry started", log.getvalue())

    def test_cosign_retry_launch_overhead_cannot_shorten_its_attempt(self):
        command = ("cosign", "attest", "--yes", "example.test/image@sha256:" + "1" * 64)
        for launch_time in (1, 2):
            now = 100
            processes = []

            def advance(seconds):
                nonlocal now
                now += seconds

            def start(args, stdout, stderr):
                if processes:
                    process = FakeCosign(args, stdout, advance=advance, exit_after=27.2, exec_delay=launch_time)
                else:
                    process = FakeCosign(args, stdout, advance=advance, exit_after=None, quit_exits=True)
                processes.append(process)
                return process

            with (self.subTest(launch_time=launch_time), redirect_stderr(io.StringIO()) as log,
                  mock_cosign_start(start),
                  patch("time.sleep", side_effect=advance) as sleep, patch("time.monotonic", side_effect=lambda: now)):
                limits = dict(timeout=28, budget=60, delays=(2,), stack_dump_grace=1)
                if launch_time == 1:
                    images.registry_output(*command, **limits)
                    self.assertEqual(processes[1].events, [("wait", 28)])
                    self.assertEqual(log.getvalue().count("Cosign retry started"), 1)
                    self.assertNotIn("Cosign retry abandoned", log.getvalue())
                else:
                    with self.assertRaises(subprocess.TimeoutExpired):
                        images.registry_output(*command, **limits)
                    retry = processes[1]
                    self.assertEqual(retry.events[0], ("kill", 0), "stop immediately when launch uses the margin")
                    self.assertEqual(retry.returncode, -signal.SIGKILL)
                    self.assertIn("Cosign retry abandoned", log.getvalue())
                    self.assertNotIn("Cosign retry started", log.getvalue())
                sleep.assert_called_once_with(2)
                self.assertLessEqual(now - 100, 60)

    def test_cosign_cancels_a_stalled_exec_handshake(self):
        command = ("cosign", "sign", "--yes", "example.test/image")
        pid = 500
        now = 100
        killed = False

        def advance(seconds):
            nonlocal now
            now += seconds

        def wait_for_exec(timeout=None):
            self.assertIsNotNone(timeout)
            advance(timeout / 1000)
            return []

        def kill(target, number):
            nonlocal killed
            self.assertEqual((target, number), (pid, signal.SIGKILL))
            killed = True

        def reap(target, flags):
            self.assertEqual((target, flags), (pid, os.WNOHANG))
            return (pid, signal.SIGKILL) if killed else (0, 0)

        with (redirect_stderr(io.StringIO()), patch("time.monotonic", side_effect=lambda: now),
              patch("time.sleep", side_effect=advance), patch.object(os, "fork", return_value=pid),
              patch.object(os, "kill", side_effect=kill) as send, patch.object(os, "waitpid", side_effect=reap),
              patch.object(select, "poll") as selector,
              patch.object(subprocess, "Popen", side_effect=AssertionError("Popen can wait indefinitely for exec"))):
            selector.return_value.poll.side_effect = wait_for_exec
            with self.assertRaises(subprocess.TimeoutExpired):
                images.registry_output(*command, timeout=28, budget=60, delays=(), stack_dump_grace=1)
            send.assert_called_once_with(pid, signal.SIGKILL)
            self.assertLessEqual(now - 100, 60)

    def test_cosign_exec_uses_one_output_and_reports_startup_errno(self):
        command = ("cosign", "sign", "--yes", "example.test/image")
        with (tempfile.TemporaryFile() as output, patch.object(os, "pipe2", return_value=(7, 8)) as pipe,
              patch.object(os, "fork", return_value=0), patch.object(os, "close") as close,
              patch.object(os, "dup2") as redirect, patch.object(signal, "signal"),
              patch.object(os, "execvp", side_effect=FileNotFoundError(2, "missing")) as execute,
              patch.object(os, "write") as report, patch.object(os, "_exit", side_effect=SystemExit(127))):
            with self.assertRaises(SystemExit) as failed:
                registry_retry.CosignProcess.start(command, output)
            self.assertEqual(failed.exception.code, 127)
            pipe.assert_called_once_with(os.O_CLOEXEC | os.O_NONBLOCK)
            close.assert_called_once_with(7)
            self.assertEqual(redirect.call_args_list, [mock.call(output.fileno(), fd) for fd in (1, 2)])
            execute.assert_called_once_with(command[0], command)
            report.assert_called_once_with(8, b"2")

    def test_cosign_preserves_normal_exit_at_startup_cutoff(self):
        command = ("cosign", "attest", "--yes", "example.test/image")
        for returncode, exit_during_kill in ((0, False), (1, False), (0, True), (1, True)):
            now = 100
            processes = []
            diagnostic = "identity token request to provider github-actions failed with status 403"

            def advance(seconds):
                nonlocal now
                now += seconds

            def start(args, stdout, stderr):
                if processes:
                    process = FakeCosign(args, stdout, advance=advance, returncode=returncode,
                                         exec_delay=2,
                                         exit_after=None if exit_during_kill else 0, exit_during_kill=exit_during_kill,
                                         lines=[diagnostic + ": fixture body\n"] if returncode else [])
                else:
                    process = FakeCosign(args, stdout, advance=advance, exit_after=None, quit_exits=True)
                processes.append(process)
                return process

            with (self.subTest(returncode=returncode, exit_during_kill=exit_during_kill),
                  redirect_stderr(io.StringIO()) as log,
                  mock_cosign_start(start), patch("time.sleep", side_effect=advance),
                  patch("time.monotonic", side_effect=lambda: now)):
                limits = dict(timeout=28, budget=60, delays=(2,), stack_dump_grace=1, retry_actions_oidc=True)
                if returncode == 0:
                    images.registry_output(*command, **limits)
                else:
                    with self.assertRaises(subprocess.CalledProcessError) as raised:
                        images.registry_output(*command, **limits)
                    self.assertEqual(raised.exception.returncode, returncode)
                    self.assertIn(diagnostic, log.getvalue())
                    self.assertIn("HTTP 403", log.getvalue())
                    self.assertNotIn("fixture body", log.getvalue())
                self.assertEqual(len(processes), 2)
                self.assertEqual(any(event[0] == "kill" for event in processes[1].events), exit_during_kill)
                self.assertIn("Cosign retry started", log.getvalue())
                self.assertNotIn("Cosign retry abandoned", log.getvalue())
                self.assertLessEqual(now - 100, 60)

    def test_publish_cli_bounds_final_cosign_error(self):
        commit, tree = "a" * 40, "b" * 40
        digest, config = "sha256:" + "1" * 64, "sha256:" + "2" * 64
        env = {"GITHUB_EVENT_NAME": "push", "GITHUB_REF": "refs/heads/main",
               "GITHUB_REPOSITORY": images.REPOSITORY, "GITHUB_WORKFLOW_SHA": commit,
               "GITHUB_RUN_ID": "1", "GITHUB_RUN_ATTEMPT": "1"}
        receipt = {"image": "control-api", "reference": f"ghcr.io/wasalx/control-api:{commit}", "commit": commit,
                   "tree": tree, "status": "built", "inspection": {"configDigest": config, "addonLicenses": {}},
                   "sourceArchiveDigest": "", "addonSource": None, "dockerfileDigest": ""}
        now = 100
        wait_for_event = Event.wait
        caller = current_thread()
        stalled, release = Event(), Event()
        workers = []
        waits = 0

        def advance(seconds):
            nonlocal now
            now += seconds

        class StalledStderr(io.StringIO):
            def write(self, text):
                if "Cosign publication failed" in text:
                    self_test.assertIsNot(current_thread(), caller)
                    workers.append(current_thread())
                    stalled.set()
                    release.wait()
                return super().write(text)

        self_test = self

        def wait(event, timeout=None):
            nonlocal waits
            if current_thread() is caller and timeout is not None:
                waits += 1
                if waits == 2:
                    stalled.wait()
                    advance(timeout)
                    return False
            return wait_for_event(event, timeout)

        def execute(args, **kwargs):
            outputs = {
                ("git", "rev-parse", "HEAD"): commit,
                ("git", "rev-parse", "HEAD^{tree}"): tree,
                ("git", "status", "--porcelain", "--untracked-files=no"): "",
                ("docker", "push"): f"digest: {digest}".encode(),
                ("docker", "buildx"): json.dumps({"mediaType": "application/vnd.oci.image.manifest.v1+json",
                                                 "config": {"digest": config}}).encode(),
            }
            key = tuple(args) if args[0] == "git" else tuple(args[:2])
            return subprocess.CompletedProcess(args, 0, stdout=outputs[key], stderr=b"")

        def start(args, stdout, stderr):
            return FakeCosign(args, stdout, advance=advance, returncode=1, lines=[
                "identity token request to provider github-actions failed with status 403: fixture body\n",
            ])

        script = RELEASE / "images-by-digest.py"
        with (tempfile.TemporaryDirectory() as directory, patch.dict(os.environ, env, clear=True),
              redirect_stderr(StalledStderr()) as log, patch.object(Event, "wait", wait),
              patch("time.monotonic", side_effect=lambda: now), patch.object(subprocess, "run", side_effect=execute),
              mock_cosign_start(start) as popen,
              patch.object(os, "_exit", side_effect=SystemExit(1)) as exit_now):
            path = Path(directory) / "receipt.json"
            images.write(path, receipt)
            with patch.object(sys, "argv", [str(script), "publish", "--output", str(path)]):
                try:
                    with self.assertRaises(SystemExit):
                        runpy.run_path(str(script), run_name="__main__")
                    self.assertTrue(stalled.is_set())
                    self.assertIn("Actions OIDC identity token request failed with HTTP 403", log.getvalue())
                    self.assertNotIn("fixture body", log.getvalue())
                    self.assertNotIn("Traceback", log.getvalue())
                    self.assertEqual(json.loads(path.read_text())["status"], "built")
                    self.assertLessEqual(now - 100, 60)
                    popen.assert_called_once()
                    exit_now.assert_called_once_with(1)
                finally:
                    release.set()
                    for worker in workers:
                        worker.join()

    def test_signing_deadline_names_the_blocked_phase_after_goroutine_stacks(self):
        commit, tree, digest = "a" * 40, "b" * 40, "sha256:" + "1" * 64
        inspection = {"configDigest": "sha256:" + "2" * 64, "addonLicenses": {}}
        manifest = json.dumps({"mediaType": "application/vnd.oci.image.manifest.v1+json",
                               "config": {"digest": inspection["configDigest"]}}).encode()
        env = {"GITHUB_EVENT_NAME": "push", "GITHUB_REF": "refs/heads/main", "GITHUB_WORKFLOW_SHA": commit,
               "GITHUB_RUN_ID": "1", "GITHUB_RUN_ATTEMPT": "1"}
        receipt = {"image": "control-api", "reference": f"ghcr.io/wasalx/control-api:{commit}",
                   "commit": commit, "tree": tree, "status": "built", "inspection": inspection,
                   "sourceArchiveDigest": "", "addonSource": None, "dockerfileDigest": ""}
        keys = "Generating ephemeral keys...\n"
        signing = "Signing artifact...\n"
        attaching = "Using payload from: synthetic.sigstore.json\n"
        before = 'before "Signing artifact" (Sigstore TUF setup, registry read, identity token or key setup)'
        sigstore = 'after "Signing artifact" (Fulcio, TSA, Rekor or local bundle output)'
        registry = "attaching signed bundle (registry write)"
        progress = {"sign": [keys, signing], "attest": [keys, signing], "attach": [attaching]}
        cases = (
            ("sign", [], before, False, None),
            ("sign", [keys], before, False, None),
            ("sign", [keys, signing], sigstore, False, None),
            ("attach", progress["attach"], registry, False, None),
            ("attest", [], before, True, None),
            ("attest", [keys], before, True, None),
            ("attest", progress["attest"], sigstore, True, None),
            ("attest", progress["attest"], None, True, 27.2),
            ("attach", progress["attach"], None, True, 28),
        )
        exited = [("wait", 28), ("signal", signal.SIGQUIT, 28), ("wait", 1)]
        for action, lines, phase, quit_exits, exit_after in cases:
            processes = []
            now = 100

            def advance(seconds):
                nonlocal now
                now += seconds

            def execute(args, **kwargs):
                if args[:2] == ("docker", "push"):
                    return subprocess.CompletedProcess(args, 0, stdout=f"digest: {digest}".encode())
                self.assertEqual(args[:3], ("docker", "buildx", "imagetools"),
                                 "Cosign must run under the stack-dump deadline")
                return subprocess.CompletedProcess(args, 0, stdout=manifest)

            def start(args, stdout, stderr):
                self.assertIs(stderr, stdout, "stdout and stderr share one timestamped stream")
                target = args[1] == action
                processes.append(FakeCosign(
                    args, stdout, advance=advance, lines=lines if target else progress[args[1]],
                    exit_after=exit_after if target else 0, quit_exits=quit_exits,
                ))
                return processes[-1]

            with (self.subTest(action=action, phase=phase, exit_after=exit_after),
                  tempfile.TemporaryDirectory() as directory, patch.dict(os.environ, env, clear=True),
                  patch.object(images, "coordinates", return_value=(commit, tree)), patch.object(images, "pull"),
                  patch.object(images, "inspect_image", return_value=inspection),
                  patch.object(images, "verify_signatures") as verify,
                  patch.object(subprocess, "run", side_effect=execute),
                  mock_cosign_start(start),
                  patch("time.sleep", side_effect=advance) as sleep,
                  patch("time.monotonic", side_effect=lambda: now),
                  redirect_stderr(io.StringIO()) as logs):
                path = Path(directory) / "receipt.json"
                images.write(path, receipt)
                log = logs.getvalue
                if exit_after is not None:
                    try:
                        images.publish(path)
                    except subprocess.TimeoutExpired as error:
                        self.fail(f"Cosign exited successfully at {exit_after:g} s but timed out: {error}")
                    verify.assert_called_once()
                    self.assertEqual(json.loads(path.read_text())["status"], "published")
                    self.assertEqual([process.args[1] for process in processes], ["sign", "attach", "attest", "attach"])
                    waits = [28, 28, 28, 28 - exit_after if action == "attest" else 28]
                    for process, wait in zip(processes, waits, strict=True):
                        self.assertEqual(len(process.events), 1)
                        self.assertEqual(process.events[0][0], "wait")
                        self.assertAlmostEqual(process.events[0][1], wait)
                    self.assertNotIn("Cosign deadline phase", log())
                    self.assertNotIn("goroutine 1 [select]:", log())
                    sleep.assert_not_called()
                    self.assertEqual(now, 100 + exit_after * (2 if action == "attach" else 1))
                else:
                    with self.assertRaises(subprocess.TimeoutExpired) as raised:
                        images.publish(path)
                    self.assertEqual(raised.exception.timeout, 28)
                    verify.assert_not_called()
                    self.assertEqual(json.loads(path.read_text())["status"], "built")
                    hung = [process for process in processes if process.args[1] == action]
                    self.assertEqual(len(hung), 2, "the timeout keeps its one in-budget retry")
                    with self.subTest(check="phase"):
                        named = re.findall(rf"^{STAMP} Cosign deadline phase: (.+)\. cosign (\w+) got SIGQUIT\b",
                                           log(), re.MULTILINE)
                        self.assertEqual(named, [(phase, action)] * 2)
                    with self.subTest(check="deadline"):
                        if quit_exits:
                            self.assertEqual([process.events for process in hung], [exited] * 2)
                            self.assertEqual(log().count("got SIGQUIT at its 28 s deadline and exited with status 2."), 2)
                            self.assertEqual(now - 100, 58)
                        else:
                            for process, grace in zip(hung, (1, 0.5), strict=True):
                                self.assertEqual(process.events[:-1], [*exited[:2], ("wait", grace), ("kill", 28 + grace)])
                                self.assertEqual(process.events[-1][0], "wait")
                                self.assertIsNotNone(process.events[-1][1])
                                self.assertIn(f"got SIGQUIT at its 28 s deadline and was killed after a {grace:g} s grace.", log())
                            self.assertEqual(now - 100, 59.5)
                    self.assertLess(log().index("goroutine 1 [select]:"), log().index("Cosign deadline phase"))
                    self.assertEqual(len(re.findall(rf"^{STAMP} crypto/x509\.", log(), re.MULTILINE)), 2)
                    self.assertEqual(sleep.call_args_list, [mock.call(2)])
                self.assertLessEqual(now - 100, 60, "the stack dump fits inside the signing budget")
                expected_lines = [
                    line for process in processes
                    for line in (lines if process.args[1] == action else progress[process.args[1]])
                ]
                for line in set(expected_lines):
                    stamped = re.findall(rf"^{STAMP} {re.escape(line.rstrip())}$", log(), re.MULTILINE)
                    self.assertEqual(len(stamped), expected_lines.count(line), line)

    def test_hosted_rehearsal_pulls_require_mirrored_fixtures(self):
        paths = [".github/workflows", ".github/actions", "scripts/release", "scripts/validate-infra.sh"]
        tracked = subprocess.check_output(["git", "ls-files", "-z", "--", *paths], cwd=ROOT)
        pull = re.compile(r"\bdocker[ \t]+(?:image[ \t]+)?pull[ \t]+([^\n;&|]+)")
        registry_pins = {
            ("scripts/release/test-foundation-keycloak.sh", '"$previous"'): ("previous", "ghcr.io"),
            ("scripts/release/test-foundation-postgres.sh", '--platform linux/amd64 "$previous"'): ("previous", "cgr.dev"),
            ("scripts/validate-infra.sh", '"$TOFU_IMAGE"'): ("TOFU_IMAGE", "ghcr.io"),
        }
        mirror_inputs = {
            ("scripts/release/installer-nightly.sh", '"$registry_image"'): ("registry_image", "nightly-registry"),
        }
        violations = []
        for filename in tracked.decode().rstrip("\0").split("\0"):
            path = Path(filename)
            if path.suffix not in {".sh", ".yaml", ".yml"}:
                continue
            source = (ROOT / path).read_text(encoding="utf-8").replace("\\\n", " ")
            for match in pull.finditer(source):
                arguments = re.split(r"\s+\d*[<>]|\)", match.group(1), maxsplit=1)[0].strip()
                site = filename, arguments
                if site in registry_pins:
                    variable, registry = registry_pins[site]
                    if re.search(rf'^\s*{variable}="?{re.escape(registry)}/[^\s"]+@sha256:[0-9a-f]{{64}}"?$', source, re.M):
                        continue
                if site in mirror_inputs:
                    variable, fixture = mirror_inputs[site]
                    prefetch = f'{variable}=$(python3 -B scripts/release/installer-mirror-images.py fixture {fixture} --pull)'
                    before, isolation, after = source.partition('export DOCKER_CONFIG="$work/docker"')
                    self.assertTrue(isolation, filename)
                    self.assertIn(prefetch, before, filename)
                    self.assertNotRegex(after, r"\bdocker[ \t]+login\b", filename)
                    probe = source.find("verify_registry_egress() {")
                    if 0 <= probe < match.start() < source.find("\n}", probe):
                        continue
                violations.append(f"{filename}: {match.group(0).strip()}")
        self.assertEqual(violations, [], "Use the mirror inventory for hosted Docker Hub fixtures")

    def test_mirror_publication_uses_active_and_staged_compose_pins(self):
        compose = mirrors.load_compose((ROOT / mirrors.COMPOSE).read_bytes())
        row = compose[mirrors.INVENTORY]["minio"]
        staged = f"{row['fallback']}:next@sha256:" + "a" * 64
        row["staged"] = staged
        base = mirrors.load_compose((ROOT / mirrors.BASE_COMPOSE).read_bytes())
        fixture_row = compose[mirrors.FIXTURES]["keycloak-bootstrap"]
        fixture_row["staged"] = "docker.io/library/node:next@sha256:" + "b" * 64
        fixtures = list(mirrors.fixture_inventory(compose, base))
        with (tempfile.TemporaryDirectory() as directory, patch.object(mirrors, "publish") as publish,
              patch.object(sys, "argv", ["installer-mirror-images.py", "publish"])):
            path = Path(directory) / mirrors.COMPOSE
            path.write_text(json.dumps(compose), encoding="utf-8")
            with patch.object(mirrors, "COMPOSE", path):
                mirrors.main()

        active = compose["services"]["minio"]["image"]
        client = compose["services"]["minio-bootstrap"]["image"]
        expected = [
            mock.call(active, active, row["fallback"]),
            mock.call(staged.replace(":next@", "@"), f"{row['mirror']}@sha256:" + "a" * 64),
            mock.call(client, client, "ghcr.io/netvark/mc"),
            mock.call(fixtures[0][2], fixtures[0][2], "docker.io/library/node"),
            mock.call("docker.io/library/node@sha256:" + "b" * 64,
                      f'{fixture_row["mirror"]}@sha256:' + "b" * 64),
        ]
        for name, upstream, reference, _ in fixtures[1:]:
            expected.append(mock.call(reference, reference, upstream))
            candidate = compose[mirrors.FIXTURES][name].get("staged")
            if candidate:
                digest = candidate.split("@")[1]
                expected.append(mock.call(f"{upstream}@{digest}", f'{reference.split("@")[0]}@{digest}'))
        self.assertEqual(publish.call_args_list, expected)

    def test_ci_fixture_mirror_keeps_the_canonical_compose_digest(self):
        compose = mirrors.load_compose((ROOT / mirrors.COMPOSE).read_bytes())
        base = mirrors.load_compose((ROOT / mirrors.BASE_COMPOSE).read_bytes())
        canonical = compose["services"]["keycloak-bootstrap"]["image"]
        digest = canonical.split("@", 1)[1]
        fixture, upstream, reference, staged = next(
            row for row in mirrors.fixture_inventory(compose, base) if row[0] == "keycloak-bootstrap"
        )
        self.assertEqual(upstream, "docker.io/library/node")
        self.assertEqual(reference, f'{compose[mirrors.FIXTURES][fixture]["mirror"]}@{digest}')
        self.assertEqual(staged, compose[mirrors.FIXTURES][fixture].get("staged"))
        unstaged = copy.deepcopy(compose)
        unstaged[mirrors.FIXTURES][fixture].pop("staged", None)
        without_candidate = next(row for row in mirrors.fixture_inventory(unstaged, base) if row[0] == fixture)
        self.assertEqual(without_candidate, (fixture, upstream, reference, None))
        with (patch.object(sys, "argv", ["installer-mirror-images.py", "fixture", fixture, "--pull"]),
              redirect_stdout(io.StringIO()) as output, patch.object(subprocess, "run") as run,
              patch.object(mirrors, "load_compose", side_effect=[compose, base])):
            mirrors.main()
        run.assert_called_once_with(["docker", "pull", reference], check=True, stdout=sys.stderr)
        self.assertEqual(output.getvalue().strip(), reference)

    def test_postgres_integration_service_uses_the_mirrored_compose_pin(self):
        full = mirrors.load_compose((ROOT / mirrors.COMPOSE).read_bytes())
        base = mirrors.load_compose((ROOT / mirrors.BASE_COMPOSE).read_bytes())
        workflow = mirrors.load_compose((ROOT / ".github/workflows/ci.yml").read_bytes())
        fixture = "portal-postgres"
        self.assertEqual(full[mirrors.FIXTURES][fixture]["base-service"], "postgres")
        _, upstream, reference, _ = next(
            row for row in mirrors.fixture_inventory(full, base) if row[0] == fixture
        )
        self.assertEqual(upstream, "docker.io/library/postgres")
        self.assertEqual(
            workflow["jobs"]["integration"]["services"]["postgres"]["image"],
            reference,
            "Update the runner service image to match the active Compose mirror",
        )

    def test_mirror_activation_accepts_unchanged_digests_from_configured_mirrors(self):
        candidate = mirrors.load_compose((ROOT / mirrors.COMPOSE).read_bytes())
        base = copy.deepcopy(candidate)
        active_references = []
        for service in candidate[mirrors.INVENTORY]:
            active = candidate["services"][service]["image"]
            base["services"][service]["image"] = active.replace("ghcr.io/wasalx/", "quay.io/minio/")
            active_references.append(active)
        rows = list(mirrors.inventory(candidate))
        with patch.object(mirrors, "verify_manifest") as verify:
            mirrors.verify_active(rows, base)
            self.assertEqual(verify.call_args_list, [
                mock.call(active, timeout=4, delays=(1, 2)) for active in active_references
            ])

        base[mirrors.INVENTORY]["minio"]["mirror"] = "ghcr.io/wasalx/other-minio"
        with patch.object(mirrors, "verify_manifest") as verify:
            with self.assertRaisesRegex(ValueError, "stage this exact digest"):
                mirrors.verify_active(rows, base)
            verify.assert_not_called()

    def test_mirror_activation_requires_base_staging_and_matching_public_bytes(self):
        base = mirrors.load_compose((ROOT / mirrors.COMPOSE).read_bytes())
        candidate = copy.deepcopy(base)
        manifest = b'{"schemaVersion":2,"layers":[]}'
        digest = images.sha256(manifest)
        staged = f"{base[mirrors.INVENTORY]['minio']['fallback']}:next@{digest}"
        reference = f"ghcr.io/wasalx/minio@{digest}"
        candidate["services"]["minio"]["image"] = reference
        rows = list(mirrors.inventory(candidate))
        inspect = ("docker", "buildx", "imagetools", "inspect", "--raw", reference)

        with patch.object(subprocess, "run") as run:
            with self.assertRaisesRegex(ValueError, "stage this exact digest"):
                mirrors.verify_active(rows, base)
            run.assert_not_called()

        base[mirrors.INVENTORY]["minio"]["staged"] = staged
        with patch.object(mirrors, "verify_manifest") as verify:
            mirrors.verify_active(rows, base)
            self.assertEqual(verify.call_args_list, [
                mock.call(active, timeout=4, delays=(1, 2)) for _, active, _, _ in rows
            ])

        for response, error in [
            (subprocess.CalledProcessError(1, inspect, stderr=b"manifest unknown"), subprocess.CalledProcessError),
            (subprocess.CompletedProcess(inspect, 0, stdout=b"wrong bytes"), ValueError),
        ]:
            with (self.subTest(error=error), patch.object(subprocess, "run",
                  side_effect=[response] if isinstance(response, Exception) else None,
                  return_value=response) as run, patch("time.sleep") as sleep,
                  redirect_stderr(io.StringIO()), self.assertRaises(error)):
                mirrors.verify_active(rows, base)
            run.assert_called_once_with(inspect, check=True, stdout=subprocess.PIPE, stderr=subprocess.PIPE, timeout=4)
            sleep.assert_not_called()

    def test_fixture_activation_requires_protected_staging_and_exact_manifest(self):
        manifest = b'{"schemaVersion":2,"layers":[]}'
        digest = images.sha256(manifest)
        name = "playwright-runtime"
        repository = "ghcr.io/wasalx/ci-playwright"
        upstream = "mcr.microsoft.com/playwright"
        active = f"{repository}@{digest}"
        current = (name, upstream, active, None)
        old = (name, upstream, f"{repository}@sha256:" + "a" * 64, f"{upstream}@{digest}")
        inspect = ("docker", "buildx", "imagetools", "inspect", "--raw", active)
        with patch.object(subprocess, "run") as run:
            for previous in [[], [(*old[:3], None)], [(name, upstream, f"ghcr.io/wasalx/other@{digest}", None)]]:
                with self.subTest(previous=previous), self.assertRaisesRegex(ValueError, "stage this"):
                    mirrors.verify_fixture(name, [current], previous)
            with self.assertRaisesRegex(ValueError, "missing from the inventory"):
                mirrors.verify_fixture(name, [], [old])
            run.assert_not_called()

        for previous in [[current], [old]]:
            with (patch.object(subprocess, "run", return_value=subprocess.CompletedProcess(inspect, 0, stdout=manifest)) as run,
                  redirect_stdout(io.StringIO()) as output):
                mirrors.verify_fixture(name, [current], previous)
            run.assert_called_once_with(inspect, check=True, stdout=subprocess.PIPE, stderr=subprocess.PIPE, timeout=8)
            self.assertEqual(output.getvalue().strip(), f"Verified {active}")

        for message in [b"manifest unknown", b"unauthorized", b"unexpected HTTP status: 429"]:
            with (self.subTest(message=message), patch.object(subprocess, "run", side_effect=subprocess.CalledProcessError(1, inspect, stderr=message)) as run,
                  redirect_stderr(io.StringIO()), self.assertRaises(subprocess.CalledProcessError)):
                mirrors.verify_fixture(name, [current], [old])
            run.assert_called_once()
        with (patch.object(subprocess, "run", return_value=subprocess.CompletedProcess(inspect, 0, stdout=b"wrong bytes")),
              self.assertRaisesRegex(ValueError, "Digest mismatch")):
            mirrors.verify_fixture(name, [current], [old])

    def test_active_mirror_retries_transient_registry_errors_within_budget(self):
        manifest = b'{"schemaVersion":2,"layers":[]}'
        digest = images.sha256(manifest)
        repository = "ghcr.io/wasalx/minio"
        compose = {
            "services": {"minio": {"image": f"{repository}@{digest}"}},
            mirrors.INVENTORY: {"minio": {"mirror": repository, "fallback": "ghcr.io/netvark/minio", "staged": None}},
        }
        rows = list(mirrors.inventory(compose))
        inspect = ("docker", "buildx", "imagetools", "inspect", "--raw", f"{repository}@{digest}")
        for reason in [b"unexpected HTTP status: 502", b"unexpected HTTP status: 429", b"net/http: TLS handshake timeout"]:
            failure = subprocess.CalledProcessError(1, inspect, stderr=reason)
            success = subprocess.CompletedProcess(inspect, 0, stdout=manifest)
            with (self.subTest(reason=reason),
                  patch.object(subprocess, "run", side_effect=[failure, failure, success]) as run,
                  patch("time.sleep") as sleep, redirect_stderr(io.StringIO())):
                mirrors.verify_active(rows, compose)
            expected = mock.call(inspect, check=True, stdout=subprocess.PIPE, stderr=subprocess.PIPE, timeout=4)
            self.assertEqual(run.call_args_list, [expected] * 3)
            self.assertEqual(sleep.call_args_list, [mock.call(1), mock.call(2)])

    def test_first_mirror_copy_waits_for_ghcr_package_link(self):
        manifest, _ = mirror_manifest()
        digest = images.sha256(manifest)
        upstream = "docker.io/library/postgres"
        mirror = "ghcr.io/wasalx/ci-new-fixture"
        reference = f"{mirror}@{digest}"
        repository = "WasalX/wasalx-platform"
        env = {
            "GITHUB_API_URL": "https://api.example.test",
            "GITHUB_SERVER_URL": "https://github.example.test",
            "GITHUB_REPOSITORY": repository,
            "GH_TOKEN": "example-token",
        }
        api_url = f"{env['GITHUB_API_URL']}/orgs/wasalx/packages/container/ci-new-fixture"
        bootstrap = [
            "docker", "buildx", "build", "--platform=linux/amd64", "--provenance=false",
            "--sbom=false", "--push", "--tag", f"{mirror}:mirror-bootstrap", "-",
        ]

        for link_appears in (True, False):
            with self.subTest(link_appears=link_appears):
                bootstrapped = linked = copied = False
                package_reads = 0

                def package_lookup(request, *, timeout):
                    nonlocal linked, package_reads
                    self.assertEqual(request.full_url, api_url)
                    self.assertEqual(request.get_header("Authorization"), f"Bearer {env['GH_TOKEN']}")
                    self.assertEqual(timeout, 5)
                    package_reads += 1
                    if not bootstrapped:
                        raise mirror_failure(request, 404)
                    linked = link_appears and package_reads >= 3
                    body = json.dumps({"repository": {"full_name": repository} if linked else None}).encode()
                    return mirror_response(body=body)

                def read(registry, selected, *, published=False):
                    self.assertEqual(selected, digest)
                    if registry.repository == upstream or copied:
                        return manifest, mirrors.IMAGE_TYPES[0]
                    raise mirrors.RegistryError(mirror, "read manifest", "HTTP 404")

                def build(command, **kwargs):
                    nonlocal bootstrapped
                    self.assertEqual(command, bootstrap)
                    self.assertEqual(package_reads, 1)
                    self.assertEqual(kwargs["input"], (
                        f'FROM scratch\nLABEL org.opencontainers.image.source="{env["GITHUB_SERVER_URL"]}/{repository}"\n'
                    ).encode())
                    self.assertTrue(kwargs["capture_output"])
                    bootstrapped = True

                def copy_manifest(target, source, selected, tag, raw, media_type, copied_digests):
                    nonlocal copied
                    self.assertEqual((target.repository, source.repository), (mirror, upstream))
                    self.assertEqual((selected, tag, raw), (digest, digest.replace(":", "-"), manifest))
                    self.assertTrue(linked, "Upstream bytes must only be copied after the package link is confirmed")
                    copied = True

                with (patch.dict(os.environ, env, clear=True),
                      patch.object(mirrors.REGISTRY_OPENER, "open", side_effect=package_lookup),
                      patch.object(mirrors.Registry, "manifest", autospec=True, side_effect=read),
                      patch.object(mirrors.Registry, "copy_manifest", autospec=True, side_effect=copy_manifest),
                      patch.object(subprocess, "run", side_effect=build) as run,
                      patch("time.sleep") as sleep, redirect_stdout(io.StringIO()), redirect_stderr(io.StringIO())):
                    if link_appears:
                        mirrors.publish(reference, reference, upstream)
                    else:
                        with self.assertRaisesRegex(ValueError, f"{mirror}: package link"):
                            mirrors.publish(reference, reference, upstream)

                self.assertEqual(copied, link_appears)
                run.assert_called_once()
                self.assertEqual(sleep.call_args_list, [mock.call(delay) for delay in ((1,) if link_appears else (1, 2, 4, 8))])
                self.assertEqual(package_reads, 3 if link_appears else 6)

    def test_mirror_copy_preserves_index_and_multi_layer_manifests_and_retries_uploads(self):
        first, blobs = mirror_manifest((b"first layer", b"second layer"))
        second, more_blobs = mirror_manifest((b"second layer", b"another layer"), media_type=mirrors.IMAGE_TYPES[1])
        blobs.update(more_blobs)
        children = {images.sha256(first): first, images.sha256(second): second}
        media_type = mirrors.INDEX_TYPES[0]
        index = (json.dumps({
            "schemaVersion": 2, "mediaType": media_type,
            "manifests": [{"digest": selected} for selected in children],
        }, indent=2) + "\n").encode()
        digest = images.sha256(index)
        mirror = "ghcr.io/wasalx/ci-postgres"
        tag = digest.replace(":", "-")
        source = f"docker.io/library/postgres@{digest}"
        manifests = {digest: index, **children}
        config, *layers = blobs
        present = {config}
        written = {}
        uploads = []
        pending = None
        locations = iter((
            ("https://ghcr.io/v2/wasalx/ci-postgres/blobs/upload/first?state=keep%2Boriginal",
             "/v2/wasalx/ci-postgres/blobs/upload/first"),
            ("?upload_id=second&state=keep%2Boriginal", "/v2/wasalx/ci-postgres/blobs/uploads/"),
            ("https://ghcr.io:443/v2/wasalx/ci-postgres/blobs/uploads/third/?state=keep%2Boriginal",
             "/v2/wasalx/ci-postgres/blobs/uploads/third/"),
        ))
        count = {"post": 0, "put": 0, "read-back": 0}

        def registry(request, *, timeout):
            nonlocal pending
            self.assertEqual(timeout, 30)
            url = urlsplit(request.full_url)
            auth = request.get_header("Authorization")
            method = request.get_method()
            if url.path == "/token":
                query = parse_qs(url.query)
                if url.netloc == "auth.example.test":
                    self.assertIsNone(auth)
                    self.assertEqual(query["scope"], ["repository:library/postgres:pull"])
                    return mirror_response(body=b'{"token":"upstream-token"}')
                self.assertEqual(url.netloc, "ghcr.io")
                self.assertTrue(auth.startswith("Basic "))
                self.assertIn(query["scope"][0], ("repository:wasalx/ci-postgres:pull,push", "repository:wasalx/ci-postgres:pull"))
                token = "push-token" if query["scope"][0].endswith("push") else "pull-token"
                return mirror_response(body=json.dumps({"token": token}).encode())
            upstream = url.netloc == "registry-1.docker.io"
            if auth is None:
                realm = "auth.example.test" if upstream else "ghcr.io"
                raise mirror_failure(request, 401, **{"WWW-Authenticate": f'Bearer realm="https://{realm}/token",service="{realm}"'})
            kind, _, item = url.path.split("/", 4)[-1].partition("/")
            if upstream:
                self.assertEqual(auth, "Bearer upstream-token")
                self.assertEqual(method, "GET")
                if kind == "manifests":
                    raw = manifests[item]
                    return mirror_response(body=raw, **{"Content-Type": json.loads(raw)["mediaType"]})
                self.assertEqual(kind, "blobs")
                return mirror_response(body=blobs[item])
            self.assertEqual(url.hostname, "ghcr.io")
            if kind == "manifests":
                if method == "PUT":
                    self.assertEqual(auth, "Bearer push-token")
                    self.assertIsNone(pending)
                    self.assertEqual(present, set(blobs) if item in (tag, images.sha256(second)) else {config, *layers[:2]})
                    raw = request.data
                    self.assertEqual(raw, manifests[digest if item == tag else item])
                    self.assertEqual(request.get_header("Content-type"), json.loads(raw)["mediaType"])
                    written[item] = raw
                    return mirror_response(201)
                self.assertEqual((method, auth, item), ("GET", "Bearer pull-token", digest))
                count["read-back"] += 1
                if count["read-back"] == 1:
                    raise mirror_failure(request, 404)
                return mirror_response(body=written[tag], **{"Content-Type": media_type})
            self.assertEqual(auth, "Bearer push-token")
            if method == "HEAD":
                self.assertEqual(kind, "blobs")
                self.assertIsNone(pending)
                return mirror_response() if item in present else mirror_response(404)
            if method == "POST":
                self.assertEqual((kind, item), ("blobs", "uploads/"))
                self.assertIsNone(pending, "Only one blob upload may be open")
                count["post"] += 1
                if count["post"] == 1:
                    raise mirror_failure(request, 429, **{"Retry-After": "3"})
                location, pending = next(locations)
                return mirror_response(202, Location=location)
            self.assertEqual(method, "PUT")
            self.assertEqual(url.path, pending)
            if pending.endswith("/third/"):
                self.assertEqual(url.netloc, "ghcr.io:443")
            query = parse_qs(url.query)
            self.assertIn("state=keep%2Boriginal&digest=", url.query)
            if pending.endswith("/uploads/"):
                self.assertEqual(query["upload_id"], ["second"])
            selected = query["digest"][0]
            self.assertEqual(request.data.read(), blobs[selected])
            self.assertEqual(int(request.get_header("Content-length")), len(blobs[selected]))
            self.assertEqual(request.get_header("Content-type"), "application/octet-stream")
            count["put"] += 1
            if count["put"] == 1:
                raise mirror_failure(request, 503)
            uploads.append(selected)
            present.add(selected)
            pending = None
            return mirror_response(201)

        env = {"GITHUB_ACTOR": "fixture-bot", "GH_TOKEN": "fixture-job-secret"}
        with (patch.dict(os.environ, env, clear=True),
              patch.object(mirrors.REGISTRY_OPENER, "open", side_effect=registry),
              patch.object(mirrors, "ensure_package_link") as link,
              patch.object(subprocess, "run", side_effect=AssertionError("Unexpected Docker copy")),
              patch("time.sleep") as sleep,
              redirect_stdout(io.StringIO()), redirect_stderr(io.StringIO()) as logs):
            mirrors.publish(source, f"{mirror}@{digest}")
        link.assert_called_once_with(mirror)
        self.assertEqual(uploads, layers)
        self.assertEqual(written, {**children, tag: index})
        self.assertEqual(count, {"post": 4, "put": 4, "read-back": 2})
        self.assertEqual(sleep.call_args_list, [mock.call(3), mock.call(1), mock.call(10)])
        self.assertNotIn("fixture-", logs.getvalue())

    def test_mirror_rejects_missing_or_untrusted_blob_upload_locations(self):
        target = mirrors.Registry("ghcr.io/wasalx/ci-postgres", authenticated=True, push=True)
        target.token = "fixture-token"
        source = mirrors.Registry("docker.io/library/postgres")
        blob = b"fixture blob"
        digest = images.sha256(blob)
        for location in (
            "",
            "http://ghcr.io/upload/session",
            "https://ghcr.io:444/upload/session",
            "https://ghcr.io/upload/session#fixture-secret",
            "https://fixture-user@ghcr.io/upload/session",
            "https://ghcr.io@other.example.test/upload/session",
            "https://other.example.test/upload/session?state=fixture-secret",
            "https://[invalid/upload/session",
        ):
            with self.subTest(location=location):
                with (patch.object(mirrors.REGISTRY_OPENER, "open", side_effect=[
                    mirror_response(404), mirror_response(body=blob),
                    mirror_response(202, Location=location),
                ]) as opened, self.assertRaisesRegex(
                    mirrors.RegistryError, f"upload blob {digest} failed \\(invalid upload location\\)"
                ) as raised):
                    target.copy_blob(source, digest)
                self.assertEqual(
                    [call.args[0].get_method() for call in opened.call_args_list],
                    ["HEAD", "GET", "POST"],
                )
                self.assertNotIn("fixture-", str(raised.exception))

    def test_mirror_stops_after_bounded_429s_and_redacts_errors(self):
        manifest, _ = mirror_manifest()
        digest = images.sha256(manifest)
        repository = "ghcr.io/wasalx/ci-postgres"
        source = f"docker.io/library/postgres@{digest}"
        mirror = f"{repository}@{digest}"
        cases = (
            ("2", [2, 2, 4], "attempt 4/4"),
            ("Wed, 21 Oct 2015 07:28:00 GMT", [5, 5, 5], "attempt 4/4"),
            ("300", [], "Retry-After exceeds retry budget"),
        )
        for header, delays, message in cases:
            with self.subTest(header=header):
                def registry(request, *, timeout):
                    if request.get_method() == "HEAD":
                        return mirror_response(404)
                    if request.get_method() == "GET":
                        return mirror_response(body=b'{"test": "config"}')
                    self.assertEqual(request.get_method(), "POST", "No manifest can be published")
                    raise mirror_failure(request, 429, **{"Retry-After": header})

                with (patch.object(mirrors.Registry, "manifest", return_value=(manifest, mirrors.IMAGE_TYPES[0])) as read,
                      patch.object(mirrors.REGISTRY_OPENER, "open", side_effect=registry) as opened,
                      patch.object(mirrors, "ensure_package_link"), patch("time.sleep") as sleep,
                      patch("time.time", return_value=1445412475),
                      redirect_stderr(io.StringIO()) as logs,
                      self.assertRaisesRegex(mirrors.RegistryError, message) as raised):
                    mirrors.publish(source, mirror, "quay.io/example/postgres")

                read.assert_called_once_with(digest)
                self.assertEqual(opened.call_count, 3 + len(delays))
                self.assertEqual(sleep.call_args_list, [mock.call(delay) for delay in delays])
                diagnostic = "".join(traceback.format_exception(raised.exception)) + logs.getvalue()
                self.assertIn("HTTP 429", diagnostic)
                self.assertNotIn("fixture-", diagnostic)
                self.assertIsNone(raised.exception.__context__)

    def test_mirror_rejects_a_registry_challenge_that_moves_job_credentials(self):
        registry = mirrors.Registry("ghcr.io/wasalx/ci-postgres", authenticated=True, push=True)
        with (patch.object(mirrors.REGISTRY_OPENER, "open") as opened,
              self.assertRaisesRegex(mirrors.RegistryError, "unexpected credential host")):
            registry.authenticate('Bearer realm="https://other.example.test/token", service="ghcr.io"')
        opened.assert_not_called()

        request = urllib.request.Request("https://ghcr.io/v2/wasalx/ci-postgres/blobs/fixture")
        request.add_unredirected_header("Authorization", "Bearer fixture-token")
        moved = mirrors.RegistryRedirect().redirect_request(
            request, None, 307, "Temporary Redirect", {}, "https://objects.example.test/blob"
        )
        self.assertIsNone(moved.get_header("Authorization"))

    def test_mirror_redacts_invalid_http_header_errors(self):
        env = {"GITHUB_API_URL": "https://api.example.test", "GH_TOKEN": "fixture-job-secret"}
        with (patch.dict(os.environ, env, clear=True),
              patch.object(mirrors.REGISTRY_OPENER, "open",
                           side_effect=ValueError("Invalid header value: Bearer fixture-job-secret")) as opened,
              self.assertRaisesRegex(mirrors.RegistryError, "invalid request or response") as raised):
            mirrors.package_repository("ghcr.io/wasalx/ci-postgres")
        opened.assert_called_once()
        self.assertIsNone(raised.exception.__context__)
        self.assertNotIn(env["GH_TOKEN"], str(raised.exception))

    def test_mirror_uses_fallback_for_upstream_failures_and_checks_read_back_digest(self):
        manifest, _ = mirror_manifest()
        digest = images.sha256(manifest)
        primary, fallback = "quay.io/minio/mc", "ghcr.io/netvark/mc"
        mirror = "ghcr.io/wasalx/mc"
        source, target = f"{primary}@{digest}", f"{mirror}@{digest}"
        calls = []

        def read(registry, selected, *, published=False):
            calls.append((registry.repository, selected, published))
            if registry.repository == primary:
                raise mirrors.RegistryError(primary, "read manifest", "HTTP 404")
            return manifest, mirrors.IMAGE_TYPES[0]

        with (patch.object(mirrors.Registry, "manifest", autospec=True, side_effect=read),
              patch.object(mirrors.Registry, "copy_manifest", autospec=True) as upload,
              patch.object(mirrors, "ensure_package_link"), redirect_stderr(io.StringIO())):
            mirrors.publish(source, target, fallback)
        self.assertEqual(calls, [(primary, digest, False), (fallback, digest, False), (mirror, digest, True)])
        self.assertEqual(upload.call_args.args[1].repository, fallback)
        self.assertEqual(upload.call_args.args[3], digest.replace(":", "-"))

        with (patch.object(mirrors.REGISTRY_OPENER, "open", return_value=mirror_response(body=b"wrong bytes")),
              patch.object(mirrors, "ensure_package_link") as link,
              self.assertRaisesRegex(ValueError, "Digest mismatch")):
            mirrors.publish(source, target, fallback)
        link.assert_not_called()

        source_bytes = mirror_response(body=manifest, **{"Content-Type": mirrors.IMAGE_TYPES[0]})
        changed_bytes = mirror_response(body=manifest.rstrip())
        with (patch.object(mirrors.REGISTRY_OPENER, "open", side_effect=[source_bytes, changed_bytes]),
              patch.object(mirrors.Registry, "copy_manifest") as upload,
              patch.object(mirrors, "ensure_package_link"), redirect_stdout(io.StringIO()) as output,
              self.assertRaisesRegex(ValueError, f"Digest mismatch for {target}")):
            mirrors.publish(source, target, fallback)
        upload.assert_called_once()
        self.assertEqual(output.getvalue(), "")

    def test_active_mirror_republishes_from_fallback_only_when_missing(self):
        manifest, _ = mirror_manifest()
        digest = images.sha256(manifest)
        repository = "ghcr.io/wasalx/mc"
        mirror = f"{repository}@{digest}"
        fallback = "ghcr.io/netvark/mc"
        available = (manifest, mirrors.IMAGE_TYPES[0])
        missing = mirrors.RegistryError(repository, "read manifest", "HTTP 404")

        with (patch.object(mirrors.Registry, "manifest", return_value=available) as read,
              patch.object(mirrors, "ensure_package_link") as ensure_link):
            mirrors.publish(mirror, mirror, fallback)
        self.assertEqual(read.call_args_list, [mock.call(digest), mock.call(digest, published=True)])
        ensure_link.assert_not_called()

        with (patch.object(mirrors.Registry, "manifest", side_effect=[missing, available, available]) as read,
              patch.object(mirrors.Registry, "copy_manifest", autospec=True) as upload,
              patch.dict(os.environ, {"GITHUB_REPOSITORY": "WasalX/wasalx-platform"}),
              patch.object(mirrors, "package_repository", return_value="wasalx/wasalx-platform") as package,
              redirect_stderr(io.StringIO()) as logs):
            mirrors.publish(mirror, mirror, fallback)
        self.assertEqual(read.call_args_list, [mock.call(digest), mock.call(digest), mock.call(digest, published=True)])
        self.assertEqual(upload.call_args.args[1].repository, fallback)
        package.assert_called_once_with(repository)
        self.assertIn(f"Could not use {mirror}. Trying the same digest from {fallback}.", logs.getvalue())

    def test_publication_pushes_only_the_commit_tag_and_uses_the_signing_identity(self):
        commit, tree, digest = "a" * 40, "b" * 40, "sha256:" + "1" * 64
        inspection = {"configDigest": "sha256:" + "2" * 64, "addonLicenses": {}}
        manifest = json.dumps({"mediaType": "application/vnd.oci.image.manifest.v1+json",
                               "config": {"digest": inspection["configDigest"]}})
        ref = "refs/heads/main"
        env = {"GITHUB_EVENT_NAME": "push", "GITHUB_REF": ref, "GITHUB_WORKFLOW_SHA": commit,
               "GITHUB_RUN_ID": "1", "GITHUB_RUN_ATTEMPT": "1", "PUBLIC_CONTACT_EMAIL": "changed-after-build"}
        contact_digest = images.sha256(b"synthetic-contact")
        identity = images.SOURCE + "/.github/workflows/branch-image.yml@" + ref
        for image in ["portal", "secret-sidecar"]:
            repository = "ghcr.io/wasalx/" + image
            receipt = {"image": image, "commit": commit, "tree": tree, "reference": repository + ":" + commit,
                       "inspection": inspection, "sourceArchiveDigest": "", "addonSource": None, "dockerfileDigest": ""}
            with self.subTest(image=image), tempfile.TemporaryDirectory() as directory, \
                    patch.dict(os.environ, env, clear=True), \
                    patch.object(images, "coordinates", return_value=(commit, tree)), \
                    patch.object(images, "registry_output", side_effect=[f"digest: {digest}".encode(), manifest,
                                                                         b"", b"", b"", b""]) as run, \
                    patch.object(images, "pull"), patch.object(images, "inspect_image", return_value=inspection):
                path = Path(directory) / "receipt.json"
                if image == "portal":
                    images.write(path, receipt)
                    with self.assertRaisesRegex(ValueError, "Invalid portal contact email digest"):
                        images.publish(path)
                    run.assert_not_called()
                    receipt["contactEmailSha256"] = contact_digest
                images.write(path, receipt)
                images.publish(path)
                published = json.loads(path.read_text())
                parameters = json.loads(path.with_suffix(".json.predicate.json").read_text())["invocation"]["parameters"]
                if image == "portal":
                    self.assertEqual(published["contactEmailSha256"], contact_digest)
                    self.assertEqual(parameters["contactEmailSha256"], contact_digest)
                else:
                    self.assertNotIn("contactEmailSha256", published)
                    self.assertNotIn("contactEmailSha256", parameters)
                reference = repository + "@" + digest
                self.assertEqual(published["workflow"], identity)
                self.assertTrue(published["verified"])
                run.assert_any_call("cosign", "verify", "--certificate-identity", identity,
                                    "--certificate-oidc-issuer", "https://token.actions.githubusercontent.com", reference,
                                    retry_missing_bundle=True)
                self.assertEqual([call for call in run.call_args_list if call.args[:2] == ("docker", "push")],
                                 [mock.call("docker", "push", receipt["reference"], retry_unknown_blob=True)])

        for event, ref in (("push", "refs/heads/dev"), ("push", "refs/heads/feature"), ("pull_request", "refs/heads/main")):
            with self.subTest(event=event, ref=ref), patch.dict(os.environ, {"GITHUB_EVENT_NAME": event, "GITHUB_REF": ref}):
                with self.assertRaisesRegex(ValueError, "requires a main push"):
                    images.publish("unused")

    def test_publication_rejects_the_ci_sidecar_before_pushing(self):
        commit, tree = "a" * 40, "b" * 40
        with tempfile.TemporaryDirectory() as directory, \
                patch.dict(os.environ, {"GITHUB_EVENT_NAME": "push", "GITHUB_REF": "refs/heads/main"}), \
                patch.object(images, "coordinates", return_value=(commit, tree)), \
                patch.object(images, "registry_output") as registry:
            path = Path(directory) / "receipt.json"
            images.write(path, {"image": "production-secret-sidecar", "commit": commit, "tree": tree,
                                "reference": "ghcr.io/wasalx/production-secret-sidecar:" + commit})
            with self.assertRaisesRegex(ValueError, "outside the publication catalog"):
                images.publish(path)
            registry.assert_not_called()

    def test_main_alias_advances_to_a_descendant_and_keeps_newer_or_unknown_tags(self):
        raw = b'{"schemaVersion":2}'
        digest = images.sha256(raw)
        repository = "ghcr.io/wasalx/portal"
        alias = repository + ":main"
        reference = repository + "@" + digest
        git_run = subprocess.run
        with tempfile.TemporaryDirectory() as directory:
            git_run(["git", "init", "--quiet"], cwd=directory, check=True)
            catalog = [{"image": "portal"}]
            catalog_path = Path(directory) / images.CATALOG_PATH
            images.write(catalog_path, catalog)
            git_run(["git", "add", images.CATALOG_PATH], cwd=directory, check=True)

            def commit(message):
                git_run(["git", "-c", "user.name=Test", "-c", "user.email=test@example.invalid", "-c",
                         "commit.gpgsign=false", "commit", "--quiet", "--allow-empty", "-m", message],
                        cwd=directory, check=True)
                return subprocess.check_output(["git", "rev-parse", "HEAD"], cwd=directory, text=True).strip()

            older, newer = commit("older"), commit("newer")
            images.write(catalog_path, [{"image": "another-image"}])
            git_run(["git", "add", images.CATALOG_PATH], cwd=directory, check=True)
            latest = commit("catalog changed on main")
            git_run(["git", "update-ref", "refs/remotes/origin/main", latest], cwd=directory, check=True)
            current = older

            def registry(*command, **kwargs):
                nonlocal current
                self.assertEqual(command[:3], ("docker", "buildx", "imagetools"))
                if command[3] == "create":
                    self.assertEqual(command[4:], ("--prefer-index=false", "--tag", alias, reference))
                    current = newer
                    return None
                self.assertEqual(command[3], "inspect")
                if command[4] == "--raw":
                    self.assertEqual(command[-1], alias)
                    return raw
                self.assertIn(command[-1], (alias, reference))
                self.assertEqual(command[4:-1], ("--format", "{{json .Image.Config.Labels}}"))
                return json.dumps({"org.opencontainers.image.revision": current}).encode()

            manifest = Path(directory) / "images-manifest.json"
            summary = Path(directory) / "summary.md"
            with patch.object(aliases.images, "ROOT", Path(directory)), \
                    patch.object(aliases, "registry_output", side_effect=registry) as registry_calls, \
                    patch.object(aliases.images, "verify_signatures") as verify, \
                    patch.object(subprocess, "run", side_effect=lambda command, **kw: git_run(command, **{"cwd": directory, **kw})), \
                    redirect_stdout(io.StringIO()) as stdout:
                for candidate, expected in ((newer, newer), (newer, newer), (older, newer), (older, None)):
                    if expected is None:
                        current = None
                    tree = images.run("git", "rev-parse", f"{candidate}^{{tree}}", cwd=directory)
                    candidate_digest = digest if candidate == newer else images.sha256(b"old manifest")
                    write_alias_manifest(manifest, alias_manifest(candidate, tree, catalog, digest=candidate_digest))
                    with patch.dict(os.environ, alias_environment(directory, candidate)):
                        aliases.advance_main_aliases(manifest)
                    self.assertEqual(current, expected)
                self.assertEqual(sum(call.args[3] == "create" for call in registry_calls.call_args_list), 1)
                verify.assert_called_once_with(reference, commit=newer)
            messages = summary.read_text(encoding="utf-8")
            self.assertIn(f"Advanced `{alias}` from `{older}` to `{newer}`", messages)
            self.assertIn(f"Kept `{alias}` at `{newer}`.", messages)
            newer_message = f"Kept `{alias}` at newer main revision `{newer}` (`{digest}`)."
            self.assertIn(newer_message, messages)
            self.assertIn(f"::notice::{newer_message}", stdout.getvalue().splitlines())
            self.assertIn(f"Skipped `{alias}` because its current revision could not be determined", messages)

            warnings = [line for line in stdout.getvalue().splitlines() if line.startswith("::warning::")]
            self.assertEqual(warnings, [f"::warning::{line[2:]}" for line in messages.splitlines()
                                        if line.startswith("- Skipped ")])
            self.assertEqual(len(warnings), 1)

    def test_main_alias_retries_create_and_raw_inspect_independently(self):
        raw = b'{"schemaVersion":2}'
        alias = "ghcr.io/wasalx/portal:main"
        reference = "ghcr.io/wasalx/portal@" + images.sha256(raw)
        commit, older = "a" * 40, "b" * 40
        create = ("docker", "buildx", "imagetools", "create", "--prefer-index=false", "--tag", alias, reference)
        inspect = ("docker", "buildx", "imagetools", "inspect", "--raw", alias)
        ancestry = ["git", "merge-base", "--is-ancestor", older, commit]
        labels = json.dumps({"org.opencontainers.image.revision": older}).encode()
        unavailable = b"unexpected status code: 503 Service Unavailable"
        with (patch.object(subprocess, "run", side_effect=[
                  subprocess.CompletedProcess([], 0, stdout=labels),
                  subprocess.CompletedProcess(ancestry, 0), subprocess.CalledProcessError(1, create, stderr=unavailable),
                  subprocess.TimeoutExpired(create, 60), subprocess.CompletedProcess(create, 0),
                  subprocess.TimeoutExpired(inspect, 20), subprocess.CalledProcessError(1, inspect, stderr=unavailable),
                  subprocess.CompletedProcess(inspect, 0, stdout=raw)]) as run,
              patch("time.sleep") as sleep, redirect_stderr(io.StringIO())):
            message, skipped = aliases.advance_alias(reference, commit)
        self.assertTrue(message.startswith("Advanced "))
        self.assertFalse(skipped)
        self.assertEqual(run.call_args_list[1:], [mock.call(ancestry, stderr=subprocess.DEVNULL, timeout=10)]
                         + [mock.call(create, check=True, stdout=None, stderr=subprocess.PIPE, timeout=60)] * 3
                         + [mock.call(inspect, check=True, stdout=subprocess.PIPE, stderr=subprocess.PIPE, timeout=20)] * 3)
        self.assertEqual(sleep.call_args_list, [mock.call(10), mock.call(20)] * 2)

    def test_main_alias_fails_after_three_registry_attempts(self):
        labels = subprocess.CompletedProcess([], 0, stdout=b'{"org.opencontainers.image.revision":"' + b"b" * 40 + b'"}')
        reference = "ghcr.io/wasalx/portal@" + images.sha256(b"manifest")
        failure = subprocess.CalledProcessError(1, "imagetools", stderr=b"unexpected status code: 502 Bad Gateway")
        ancestry = subprocess.CompletedProcess("git merge-base", 0)
        for stage, prefix in (("lookup", []), ("create", [labels, ancestry]),
                              ("inspect", [labels, ancestry, subprocess.CompletedProcess([], 0)])):
            with self.subTest(stage=stage):
                with (patch.object(subprocess, "run", side_effect=prefix + [failure] * 3) as run,
                      patch("time.sleep") as sleep, redirect_stderr(io.StringIO()), self.assertRaises(subprocess.CalledProcessError)):
                    aliases.advance_alias(reference, "a" * 40)
                self.assertEqual(run.call_count, len(prefix) + 3)
                self.assertEqual(sleep.call_args_list, [mock.call(10), mock.call(20)])

    def test_main_alias_digest_mismatch_fails_without_retry(self):
        reference = "ghcr.io/wasalx/portal@" + images.sha256(b"manifest")
        commit = "a" * 40
        for current in ("b" * 40, commit):
            labels = json.dumps({"org.opencontainers.image.revision": current}).encode()
            responses = [labels, b"wrong", b"{}"] if current == commit else [labels, None, b"wrong", b"{}"]
            with (self.subTest(current=current),
                  patch.object(subprocess, "run", return_value=subprocess.CompletedProcess([], 0)) as run,
                  patch.object(aliases, "registry_output", side_effect=responses) as registry,
                  self.assertRaisesRegex(ValueError, "alias digest mismatch")):
                aliases.advance_alias(reference, commit)
            self.assertEqual(run.call_count, int(current != commit))
            self.assertEqual(registry.call_count, len(responses))

    def test_alias_digest_mismatch_requires_a_newer_commit_on_main(self):
        repository = "ghcr.io/wasalx/portal"
        commit, other = "a" * 40, "b" * 40
        reference = repository + "@" + images.sha256(b"candidate manifest")
        raw = b"observed manifest"
        observed = repository + "@" + images.sha256(raw)

        def labels(revision):
            return json.dumps({"org.opencontainers.image.revision": revision}).encode()

        cases = (
            ("newer", other, [0, 0], True),
            ("older", other, [1], False),
            ("unknown", None, [], False),
            ("off-main", other, [0, 1], False),
            ("same commit without verified provenance", commit, [], False),
        )
        for name, revision, statuses, accepted in cases:
            with (
                self.subTest(name=name),
                patch.object(aliases, "registry_output", side_effect=[labels(commit), raw, labels(revision)]) as registry,
                patch.object(subprocess, "run", side_effect=[
                    subprocess.CompletedProcess([], status) for status in statuses
                ]) as git,
                patch.object(aliases.images, "verify_signatures") as verify,
            ):
                if accepted:
                    message, annotation = aliases.advance_alias(reference, commit)
                    self.assertEqual(annotation, "notice")
                    self.assertIn(other, message)
                    verify.assert_called_once_with(observed, commit=other)
                elif revision == commit:
                    verify.side_effect = RuntimeError("no matching signatures")
                    with self.assertRaisesRegex(RuntimeError, "no matching signatures"):
                        aliases.advance_alias(reference, commit)
                    verify.assert_called_once_with(observed, commit=commit)
                else:
                    with self.assertRaisesRegex(ValueError, "alias digest mismatch"):
                        aliases.advance_alias(reference, commit)
                    verify.assert_not_called()
                self.assertEqual(
                    registry.call_args_list[-1],
                    mock.call(*aliases.IMAGETOOLS, "inspect", "--format", "{{json .Image.Config.Labels}}", observed, timeout=20),
                )
                self.assertEqual(git.call_count, len(statuses))

    def test_same_commit_rerun_keeps_the_original_signed_digest(self):
        repository = "ghcr.io/wasalx/connector-worker"
        commit = "a" * 40
        labels = json.dumps({"org.opencontainers.image.revision": commit}).encode()
        raw = b"first attempt manifest"
        observed = f"{repository}@{images.sha256(raw)}"
        rebuilt = f"{repository}@{images.sha256(b'second attempt manifest')}"
        with (
            patch.object(aliases, "registry_output", side_effect=[labels, raw, labels]) as registry,
            patch.object(aliases.images, "verify_signatures") as verify,
            patch.object(subprocess, "run") as git,
        ):
            message, annotation = aliases.advance_alias(rebuilt, commit)
        self.assertEqual(annotation, "notice")
        self.assertIn("same main revision", message)
        self.assertIn(images.sha256(raw), message)
        self.assertEqual([call.args[3] for call in registry.call_args_list], ["inspect"] * 3)
        self.assertEqual(registry.call_args.args[-1], observed)
        verify.assert_called_once_with(observed, commit=commit)
        git.assert_not_called()

    def test_alias_forged_revision_cannot_pass_provenance_verification(self):
        repository = "ghcr.io/wasalx/connector-worker"
        commit, newer = "a" * 40, "b" * 40
        labels = json.dumps({"org.opencontainers.image.revision": commit}).encode()
        raw = b"unverified manifest"
        observed = f"{repository}@{images.sha256(raw)}"
        candidate = f"{repository}@{images.sha256(b'candidate manifest')}"
        for claim, diagnostic in (
            (commit, b"no matching signatures"),
            (newer, b"certificate identity mismatch"),
        ):
            observed_labels = json.dumps({"org.opencontainers.image.revision": claim}).encode()
            failure = subprocess.CalledProcessError(1, "cosign", stderr=diagnostic)
            with (
                self.subTest(claim=claim),
                patch.object(aliases, "registry_output", side_effect=[labels, raw, observed_labels]) as registry,
                patch.object(aliases, "ancestry_status", return_value=0),
                patch.object(aliases.images, "registry_output", side_effect=failure) as cosign,
                self.assertRaisesRegex(RuntimeError, diagnostic.decode()),
            ):
                aliases.advance_alias(candidate, commit)
            self.assertEqual([call.args[3] for call in registry.call_args_list], ["inspect"] * 3)
            cosign.assert_called_once()
            self.assertEqual(cosign.call_args.args[:2], ("cosign", "verify"))
            self.assertEqual(cosign.call_args.args[-3:], ("--certificate-github-workflow-sha", claim, observed))

    def test_main_alias_retries_stale_read_after_write_until_digest_converges(self):
        repository = "ghcr.io/wasalx/zammad"
        alias = repository + ":main"
        older_raw = b'{"schemaVersion":2,"stage":"older"}'
        current_raw = b'{"schemaVersion":2,"stage":"current"}'
        candidate_raw = b'{"schemaVersion":2,"stage":"candidate"}'
        candidate_ref = repository + "@" + images.sha256(candidate_raw)
        current_ref = repository + "@" + images.sha256(current_raw)
        older_ref = repository + "@" + images.sha256(older_raw)
        git_run = subprocess.run

        def make_commit(directory, message):
            git_run(
                ["git", "-c", "user.name=Test", "-c", "user.email=test@example.invalid",
                 "-c", "commit.gpgsign=false", "commit", "--quiet", "--allow-empty", "-m", message],
                cwd=directory, check=True,
            )
            return subprocess.check_output(["git", "rev-parse", "HEAD"], cwd=directory, text=True).strip()

        def labels(revision):
            return json.dumps({"org.opencontainers.image.revision": revision}).encode()

        with tempfile.TemporaryDirectory() as directory:
            git_run(["git", "init", "--quiet"], cwd=directory, check=True)
            older = make_commit(directory, "older")
            current = make_commit(directory, "current")
            candidate = make_commit(directory, "candidate")
            git_run(["git", "update-ref", "refs/remotes/origin/main", candidate], cwd=directory, check=True)

            cases = (
                (
                    "pre-update current revision",
                    candidate_ref,
                    candidate,
                    current,
                    [current_raw, current_raw, candidate_raw],
                    {current_ref: labels(current)},
                    [2, 4],
                    True,
                    f"Advanced `{alias}` from `{current}` to `{candidate}`.",
                    None,
                ),
                (
                    "older ancestor of current",
                    candidate_ref,
                    candidate,
                    current,
                    [older_raw, candidate_raw],
                    {older_ref: labels(older)},
                    [2],
                    True,
                    f"Advanced `{alias}` from `{current}` to `{candidate}`.",
                    None,
                ),
                (
                    "superseded commit with cross-run stale read",
                    current_ref,
                    current,
                    candidate,
                    [older_raw, candidate_raw],
                    {older_ref: labels(older), candidate_ref: labels(candidate)},
                    [2],
                    False,
                    f"Kept `{alias}` at newer main revision `{candidate}` (`{images.sha256(candidate_raw)}`).",
                    "notice",
                ),
            )
            for (
                name,
                reference,
                commit,
                initial_revision,
                raw_reads,
                digest_labels,
                expected_delays,
                expect_create,
                expected_message,
                expected_annotation,
            ) in cases:
                with self.subTest(name=name):
                    now = 100.0
                    reads = iter(raw_reads)
                    inspected_digests = []
                    created = []

                    def advance_clock(delay):
                        nonlocal now
                        now += delay

                    def registry(*command, **kwargs):
                        if command[3] == "create":
                            created.append(command)
                            return None
                        if command[4] == "--raw":
                            self.assertEqual(command[-1], alias)
                            return next(reads)
                        target = command[-1]
                        if target == alias:
                            return labels(initial_revision)
                        inspected_digests.append(target)
                        return digest_labels[target]

                    with (
                        patch.object(aliases, "registry_output", side_effect=registry),
                        patch.object(aliases.images, "verify_signatures") as verify,
                        patch.object(
                            subprocess,
                            "run",
                            side_effect=lambda command, **kw: git_run(command, **{"cwd": directory, **kw}),
                        ),
                        patch.object(aliases, "monotonic", side_effect=lambda: now),
                        patch.object(aliases, "sleep", side_effect=advance_clock) as sleep,
                        redirect_stderr(io.StringIO()) as stderr,
                    ):
                        message, annotation = aliases.advance_alias(reference, commit)
                    self.assertEqual(message, expected_message)
                    self.assertEqual(annotation, expected_annotation)
                    self.assertEqual(len(created), int(expect_create))
                    self.assertEqual(sleep.call_args_list, [mock.call(delay) for delay in expected_delays])
                    self.assertIn("Stale read-after-write", stderr.getvalue())
                    self.assertEqual(inspected_digests, list(digest_labels))
                    if expect_create:
                        verify.assert_not_called()
                    else:
                        verify.assert_called_once_with(candidate_ref, commit=candidate)

    def test_main_alias_stale_read_fails_closed_after_retry_or_budget_exhaustion(self):
        repository = "ghcr.io/wasalx/production-cloudflared"
        alias = repository + ":main"
        stale_raw = b'{"schemaVersion":2,"stage":"stale"}'
        candidate_raw = b'{"schemaVersion":2,"stage":"candidate"}'
        stale_ref = repository + "@" + images.sha256(stale_raw)
        candidate_ref = repository + "@" + images.sha256(candidate_raw)
        current, commit = "b" * 40, "a" * 40
        stale_labels = json.dumps({"org.opencontainers.image.revision": current}).encode()

        cases = (
            ("retry limit exhausted", [100.0, 100.0, 102.0, 102.0, 106.0, 106.0, 114.0], [2, 4, 8], 4),
            ("budget exhausted", [100.0, 129.0], [], 1),
        )
        for name, ticks, expected_delays, expected_raw_reads in cases:
            with self.subTest(name=name):
                clock = iter(ticks)
                raw_reads = 0

                def registry(*command, **kwargs):
                    nonlocal raw_reads
                    if command[3] == "create":
                        return None
                    if command[4] == "--raw":
                        raw_reads += 1
                        return stale_raw
                    self.assertIn(command[-1], (alias, stale_ref))
                    return stale_labels

                with (
                    patch.object(aliases, "registry_output", side_effect=registry),
                    patch.object(aliases, "ancestry_status", side_effect=lambda ancestor, descendant: 0 if (ancestor, descendant) == (current, commit) else 1),
                    patch.object(aliases.images, "verify_signatures") as verify,
                    patch.object(aliases, "monotonic", side_effect=lambda: next(clock)),
                    patch.object(aliases, "sleep") as sleep,
                    redirect_stderr(io.StringIO()),
                    self.assertRaisesRegex(ValueError, "Discovery alias digest mismatch"),
                ):
                    aliases.advance_alias(candidate_ref, commit)
                self.assertEqual(raw_reads, expected_raw_reads)
                self.assertEqual(sleep.call_args_list, [mock.call(delay) for delay in expected_delays])
                verify.assert_not_called()

    def test_main_alias_unrelated_digest_mismatch_fails_closed_without_retry(self):
        repository = "ghcr.io/wasalx/zammad"
        alias = repository + ":main"
        candidate_raw = b'{"schemaVersion":2,"stage":"candidate"}'
        unrelated_raw = b'{"schemaVersion":2,"stage":"unrelated"}'
        candidate_ref = repository + "@" + images.sha256(candidate_raw)
        unrelated_ref = repository + "@" + images.sha256(unrelated_raw)
        git_run = subprocess.run

        def make_commit(directory, message):
            git_run(
                ["git", "-c", "user.name=Test", "-c", "user.email=test@example.invalid",
                 "-c", "commit.gpgsign=false", "commit", "--quiet", "--allow-empty", "-m", message],
                cwd=directory, check=True,
            )
            return subprocess.check_output(["git", "rev-parse", "HEAD"], cwd=directory, text=True).strip()

        with tempfile.TemporaryDirectory() as directory:
            git_run(["git", "init", "--quiet"], cwd=directory, check=True)
            base = make_commit(directory, "base")
            current = make_commit(directory, "current")
            commit = make_commit(directory, "commit")
            git_run(["git", "update-ref", "refs/remotes/origin/main", commit], cwd=directory, check=True)
            git_run(["git", "checkout", "--quiet", "-b", "diverged", base], cwd=directory, check=True)
            diverged = make_commit(directory, "diverged")

            raw_reads = 0

            def registry(*command, **kwargs):
                nonlocal raw_reads
                if command[3] == "create":
                    return None
                if command[4] == "--raw":
                    raw_reads += 1
                    return unrelated_raw
                target = command[-1]
                revision = current if target == alias else diverged
                self.assertIn(target, (alias, unrelated_ref))
                return json.dumps({"org.opencontainers.image.revision": revision}).encode()

            with (
                patch.object(aliases, "registry_output", side_effect=registry),
                patch.object(aliases.images, "verify_signatures") as verify,
                patch.object(
                    subprocess,
                    "run",
                    side_effect=lambda command, **kw: git_run(command, **{"cwd": directory, **kw}),
                ),
                patch.object(aliases, "monotonic", return_value=100.0),
                patch.object(aliases, "sleep") as sleep,
                self.assertRaisesRegex(ValueError, "Discovery alias digest mismatch"),
            ):
                aliases.advance_alias(candidate_ref, commit)
            self.assertEqual(raw_reads, 1)
            sleep.assert_not_called()
            verify.assert_not_called()

    def test_alias_lookup_skips_missing_alias_and_fails_fast_on_denied_access(self):
        reference = "ghcr.io/wasalx/portal@" + images.sha256(b"manifest")
        for diagnostic in (b"ERROR: ghcr.io/wasalx/portal:main: not found", b"denied: unauthorized"):
            failure = subprocess.CalledProcessError(1, "imagetools", stderr=diagnostic)
            with (self.subTest(diagnostic=diagnostic), patch.object(subprocess, "run", side_effect=failure) as run,
                  patch("time.sleep") as sleep, redirect_stderr(io.StringIO())):
                if diagnostic.endswith(b"not found"):
                    message, skipped = aliases.advance_alias(reference, "a" * 40)
                    self.assertTrue(skipped)
                    self.assertIn("current revision could not be determined", message)
                else:
                    with self.assertRaises(subprocess.CalledProcessError):
                        aliases.advance_alias(reference, "a" * 40)
                run.assert_called_once()
                sleep.assert_not_called()

    def test_main_alias_warns_when_git_ancestry_is_unknown(self):
        commit, older, tree = "a" * 40, "b" * 40, "c" * 40
        labels = json.dumps({"org.opencontainers.image.revision": older}).encode()
        catalog = [{"image": "portal"}]
        with tempfile.TemporaryDirectory() as directory:
            manifest = Path(directory) / "manifest.json"
            summary = Path(directory) / "summary.md"
            write_alias_manifest(manifest, alias_manifest(commit, tree, catalog))
            env = alias_environment(directory, commit)
            with (patch.dict(os.environ, env), patch.object(aliases, "registry_output", return_value=labels) as read,
                  patch.object(aliases.images, "run", return_value=tree),
                  patch.object(aliases.images, "catalog", return_value=catalog),
                  patch.object(subprocess, "run", return_value=subprocess.CompletedProcess([], 128)) as run,
                  redirect_stdout(io.StringIO()) as stdout):
                aliases.advance_main_aliases(manifest)
            read.assert_called_once()
            run.assert_called_once_with(["git", "merge-base", "--is-ancestor", older, commit],
                                        stderr=subprocess.DEVNULL, timeout=10)
            message = f"Skipped `ghcr.io/wasalx/portal:main` because ancestry from `{older}` could not be verified."
            self.assertEqual(stdout.getvalue(), f"::warning::{message}\n")
            self.assertEqual(summary.read_text(encoding="utf-8"), f"- {message}\n")

    def test_main_alias_event_guards_prevent_registry_access(self):
        commit = "a" * 40
        with tempfile.TemporaryDirectory() as directory:
            manifest = Path(directory) / "manifest.json"
            summary = Path(directory) / "summary.md"
            env = alias_environment(directory, commit)
            event_path = Path(env["GITHUB_EVENT_PATH"])
            event = json.loads(event_path.read_bytes())
            with patch.dict(os.environ, env), patch.object(aliases, "advance_alias") as advance:
                for key, value in (("GITHUB_EVENT_NAME", "pull_request"), ("GITHUB_REF", "refs/heads/feature"),
                                   ("GITHUB_REPOSITORY", "example/fork")):
                    with (self.subTest(guard=key), patch.dict(os.environ, {key: value}),
                          self.assertRaisesRegex(ValueError, "require a completed main CI push")):
                        aliases.advance_main_aliases(manifest)
                for key, value in (("conclusion", "failure"), ("event", "pull_request"), ("head_branch", "feature"),
                                   ("path", ".github/workflows/other.yml"), ("head_repository", {"full_name": "example/fork"})):
                    images.write(event_path, {**event, "workflow_run": {**event["workflow_run"], key: value}})
                    with self.subTest(key=key), self.assertRaisesRegex(ValueError, "require a completed main CI push"):
                        aliases.advance_main_aliases(manifest)
                for key, value in (("head_sha", "main"), ("id", 0), ("run_attempt", "2")):
                    images.write(event_path, {**event, "workflow_run": {**event["workflow_run"], key: value}})
                    with self.subTest(key=key), self.assertRaisesRegex(ValueError, "Invalid triggering"):
                        aliases.advance_main_aliases(manifest)
                advance.assert_not_called()
            self.assertFalse(summary.exists())

    def test_main_alias_requires_a_complete_bound_publication_before_registry_access(self):
        commit, tree = "a" * 40, "b" * 40
        catalog = images.catalog()
        complete = alias_manifest(commit, tree, catalog)
        allowed_pending = alias_manifest(commit, tree, catalog, pending=images.addon_images(catalog))
        with (tempfile.TemporaryDirectory() as directory, patch.object(aliases.images, "run", return_value=tree),
              patch.object(aliases.images, "catalog", return_value=catalog) as historical_catalog,
              patch.object(aliases, "advance_alias", return_value=("Verified alias.", False)) as advance,
              redirect_stdout(io.StringIO()) as stdout):
            path = Path(directory) / "images-manifest.json"
            env = alias_environment(directory, commit)
            with patch.dict(os.environ, env):
                for binding, error in [({"attempt": "3"}, "later CI attempt"), ({"runId": "124"}, "triggering run"),
                                       ({"manifestSha256": images.sha256(b"other bytes")}, "manifest bytes")]:
                    with self.subTest(binding=binding), self.assertRaisesRegex(ValueError, error):
                        write_alias_manifest(path, complete, **binding)
                        aliases.advance_main_aliases(path)
                write_alias_manifest(path, complete)
                path.with_name("images-manifest-attempt.json").unlink()
                with self.assertRaisesRegex(ValueError, "producing-attempt binding"):
                    aliases.advance_main_aliases(path, validate_only=True)

                for key, value in [("images", {}), ("images", {"portal": complete["images"]["portal"]}),
                                   ("tree", "c" * 40), ("commit", "c" * 40), ("schemaVersion", 2),
                                   ("repository", "example/other"), ("platform", "linux/arm64"),
                                   ("publicationComplete", False)]:
                    write_alias_manifest(path, {**complete, key: value})
                    with self.subTest(key=key, value=value), self.assertRaises(ValueError):
                        aliases.advance_main_aliases(path)

                for key, value in [("tree", "c" * 40), ("platform", "linux/arm64"), ("verified", False),
                                   ("digest", "main"), ("status", "built"), ("workflow", "other"),
                                   ("workflowSha", "c" * 40), ("runId", "124"), ("runAttempt", "3")]:
                    invalid = copy.deepcopy(complete)
                    invalid["images"]["portal"][key] = value
                    write_alias_manifest(path, invalid)
                    with self.subTest(row_key=key), self.assertRaises(ValueError):
                        aliases.advance_main_aliases(path)

                for image in ("zammad", "portal"):
                    invalid = copy.deepcopy(complete)
                    row = invalid["images"].pop(image)
                    invalid["pending"][image] = {key: row[key] for key in ("image", "commit", "tree", "platform")}
                    invalid["pending"][image]["status"] = "pending add-on source"
                    invalid["publicationComplete"] = False
                    write_alias_manifest(path, invalid)
                    with self.subTest(pending=image), self.assertRaises(ValueError):
                        aliases.advance_main_aliases(path)
                invalid = copy.deepcopy(allowed_pending)
                invalid["pending"]["zammad"]["pullReference"] = complete["images"]["zammad"]["pullReference"]
                write_alias_manifest(path, invalid)
                with self.assertRaisesRegex(ValueError, "cannot contain publication claims"):
                    aliases.advance_main_aliases(path, validate_only=True)
                advance.assert_not_called()
                self.assertFalse(Path(env["GITHUB_OUTPUT"]).exists())

                write_alias_manifest(path, complete, attempt="1")
                aliases.advance_main_aliases(path, validate_only=True)
                aliases.advance_main_aliases(path)
                self.assertEqual(Path(env["GITHUB_OUTPUT"]).read_text(), "ready=false\n")
                self.assertIn("HELD_PRIOR_ATTEMPT: CI run 123 attempt 2 reused the manifest from attempt 1",
                              stdout.getvalue())
                advance.assert_not_called()

                for manifest in (complete, allowed_pending):
                    write_alias_manifest(path, manifest)
                    aliases.advance_main_aliases(path, validate_only=True)
                    self.assertTrue(Path(env["GITHUB_OUTPUT"]).read_text().endswith("ready=true\n"))
                    advance.assert_not_called()
                    aliases.advance_main_aliases(path)
                    self.assertEqual(advance.call_args_list,
                                     [mock.call(row["pullReference"], commit) for row in manifest["images"].values()])
                    advance.reset_mock()
            historical_catalog.assert_called_with(commit=commit)

    def test_failed_alias_is_recorded_without_changing_immutable_publication_receipt(self):
        commit, tree = "a" * 40, "b" * 40
        catalog = [{"image": image} for image in ("portal", "worker", "zammad")]
        with tempfile.TemporaryDirectory() as directory:
            manifest = Path(directory) / "manifest.json"
            summary = Path(directory) / "summary.md"
            write_alias_manifest(manifest, alias_manifest(commit, tree, catalog))
            artifact = manifest.read_bytes()
            failure = subprocess.CalledProcessError(1, "imagetools", stderr=b"error: unauthorized")
            with (patch.dict(os.environ, alias_environment(directory, commit)), redirect_stdout(io.StringIO()) as logs,
                  patch.object(aliases.images, "run", return_value=tree),
                  patch.object(aliases.images, "catalog", return_value=catalog),
                  patch.object(aliases, "advance_alias", side_effect=[("Advanced portal.", False), failure]) as advance,
                  self.assertRaises(subprocess.CalledProcessError)):
                aliases.advance_main_aliases(manifest)
            self.assertEqual(advance.call_count, 2)
            self.assertEqual(manifest.read_bytes(), artifact)
            self.assertIn("::error::Failed to verify", logs.getvalue())
            self.assertIn("Advanced portal.", summary.read_text(encoding="utf-8"))
            self.assertIn("Failed to verify `ghcr.io/wasalx/worker:main`", summary.read_text(encoding="utf-8"))

    def test_release_verifies_every_digest_against_the_tagged_commit(self):
        commit, tree = "a" * 40, "b" * 40
        config = "sha256:" + "2" * 64
        raw = json.dumps({"mediaType": "application/vnd.oci.image.manifest.v1+json",
                          "config": {"digest": config}}).encode()
        digest = images.sha256(raw)
        records = [{"image": r["image"], "commit": commit, "tree": tree, "status": "published",
                    "digest": digest, "configDigest": config, "verified": True, "workflow": images.MAIN_PUBLISHER,
                    "pullReference": f"ghcr.io/wasalx/{r['image']}@{digest}"} for r in images.catalog()]
        manifest = images.assemble(records)
        with tempfile.TemporaryDirectory() as directory, \
                patch.object(images, "coordinates", return_value=(commit, tree)), \
                patch.object(images.subprocess, "check_output", return_value=raw) as inspect, \
                patch.object(images, "registry_output") as cosign:
            path = Path(directory) / "images-manifest.json"
            path.write_text(json.dumps(manifest, indent=2) + "\n", encoding="utf-8", newline="\n")
            images.verify_publication(path)
            self.assertEqual(inspect.call_count, 21)
            common = ["--certificate-identity", images.MAIN_PUBLISHER,
                      "--certificate-oidc-issuer", "https://token.actions.githubusercontent.com",
                      "--certificate-github-workflow-sha", commit]
            expected = []
            for row in manifest["images"].values():
                ref = row["pullReference"]
                expected.extend([mock.call("cosign", "verify", *common, ref, retry_missing_bundle=False),
                                 mock.call("cosign", "verify-attestation", *common, "--type", "slsaprovenance", ref,
                                           retry_missing_bundle=False)])
            self.assertEqual(cosign.call_args_list, expected)
            cosign.reset_mock()
            inspect.return_value = raw + b" "
            with self.assertRaisesRegex(ValueError, "manifest digest mismatch"):
                images.verify_publication(path)
            cosign.assert_not_called()
            for key, value in [("commit", "c" * 40), ("publicationComplete", False), ("images", {})]:
                altered = {**manifest, key: value}
                path.write_text(json.dumps(altered, indent=2) + "\n", encoding="utf-8", newline="\n")
                inspect.reset_mock()
                with self.subTest(key=key), self.assertRaises(ValueError):
                    images.verify_publication(path)
                inspect.assert_not_called()

    def test_workflow_restricts_publication_permissions_and_actions(self):
        text = (ROOT / ".github/workflows/branch-image.yml").read_text()
        scheduled_workflow = (ROOT / ".github/workflows/scheduled.yml").read_text()
        self.assertEqual(text.count("driver-opts: image=moby/buildkit:v0.26.3"), 1)
        self.assertNotIn("pull_request_target", text + scheduled_workflow)
        self.assertEqual(text.count("packages: write"), 1)
        self.assertEqual(text.count("id-token: write"), 2)
        self.assertEqual(text.count("attestations: write"), 1)
        bodies = {}
        header, jobs = text.split("jobs:\n", 1)
        self.assertEqual(
            re.findall(r"(?m)^permissions:(?:\n  [^\n]+)+", header),
            ["permissions:\n  contents: read"],
        )
        blocks = re.split(r"(?m)^  ([\w-]+):\n", jobs)
        bodies.update(zip(blocks[1::2], blocks[2::2]))
        sched_header, sched_jobs = scheduled_workflow.split("jobs:\n", 1)
        self.assertEqual(
            re.findall(r"(?m)^permissions:(?:\n  [^\n]+)+", sched_header),
            ["permissions:\n  contents: read"],
        )
        sched_blocks = dict(zip(*[iter(re.split(r"(?m)^  ([\w-]+):\n", sched_jobs)[1:])] * 2))
        alias_body = sched_blocks["aliases"]
        self.assertEqual(alias_body.count("packages: write"), 1)
        self.assertNotIn("id-token: write", alias_body)
        self.assertNotIn("attestations: write", alias_body)
        bodies["aliases"] = alias_body
        grants = {
            "matrix": ["contents: read"],
            "queue": ["actions: read", "contents: read", "pull-requests: read"],
            "publish": ["actions: read", "contents: read", "packages: write", "id-token: write"],
            "manifest": ["actions: read", "contents: read", "id-token: write", "attestations: write"],
            "aliases": ["actions: read", "contents: read", "packages: write"],
        }
        self.assertEqual(bodies.keys(), grants.keys())
        provenance = "actions/attest-build-provenance@4d101475d8b20a2381f78447822ac1eab6504dd8"
        for name, body in bodies.items():
            with self.subTest(job=name):
                self.assertIn("runs-on: ubuntu-24.04", body)
                self.assertIn("HOSTED_KIND: ${{ runner.environment }}", body)
                self.assertIn('test "$HOSTED_KIND" = github-hosted', body)
                permissions = re.findall(r"(?m)^    permissions:((?:\n      [^\n]+)+)", body)
                self.assertEqual(len(permissions), 1)
                self.assertCountEqual(
                    [line.strip() for line in permissions[0].strip().splitlines()],
                    grants[name],
                )
                self.assertEqual("secrets.GITHUB_TOKEN" in body, name in ("publish", "aliases"))
                self.assertEqual(
                    re.findall(r"uses: (actions/attest-build-provenance@\S+)", body),
                    [provenance] * 2 if name == "manifest" else [],
                )
        guard = ("github.event_name == 'push' && github.ref == 'refs/heads/main'"
                 " && github.repository == 'WasalX/wasalx-platform'")
        self.assertIn(guard, bodies["publish"])
        self.assertIn(guard, bodies["manifest"])
        self.assertNotRegex(bodies["publish"], r"(?m)^    environment:")
        self.assertIn(guard, bodies["queue"])
        self.assertRegex(bodies["publish"], r"(?m)^    needs: \[queue, matrix\]$")
        self.assertIn("ref: ${{ github.sha }}", bodies["publish"])
        build = 'images-by-digest.py build --cache read-write --image "$IMAGE" --output "records/$IMAGE.json"'
        publish = 'images-by-digest.py publish --output "records/$IMAGE.json"'
        self.assertLess(bodies["publish"].index(build), bodies["publish"].index(publish))
        self.assertNotIn("actions/download-artifact@", bodies["publish"])
        self.assertNotIn("url:", text)
        allowed = {"actions/attest-build-provenance", "actions/checkout", "actions/setup-node",
                   "actions/upload-artifact", "actions/download-artifact",
                   "docker/setup-buildx-action", "docker/login-action", "sigstore/cosign-installer"}
        actions = re.findall(r"uses: (\S+)", text + alias_body)
        cosign_action = "./.github/actions/cosign"
        self.assertEqual(actions.count(cosign_action), 2)
        self.assertEqual(text.count(f"uses: {cosign_action}"), 1)
        self.assertEqual(alias_body.count(f"uses: {cosign_action}"), 1)
        actions = [action for action in actions if action != cosign_action]
        install = (ROOT / cosign_action / "action.yml").read_text()
        nested = re.findall(r"uses: (\S+)", install)
        self.assertEqual(len(nested), 1)
        self.assertTrue(nested[0].startswith("sigstore/cosign-installer@"))
        for action in actions + nested:
            name, sha = action.split("@")
            self.assertIn(name, allowed)
            self.assertRegex(sha, r"^[a-f0-9]{40}$")


if __name__ == "__main__":
    unittest.main()
