import hashlib
import json
import os
import runpy
import subprocess
import sys
import tempfile
import unittest
from pathlib import Path
from unittest.mock import patch

ROOT = Path(__file__).resolve().parents[1]
KIT = runpy.run_path(str(ROOT / "scripts/release/production-deploy.py"))
REPO = KIT["REPO"]
COMMIT = "a" * 40
DIGEST = "sha256:" + "b" * 64
PULL = f"ghcr.io/wasalx/portal@{DIGEST}"
TAG = "v1.2.3"
MANIFEST = {
    "schemaVersion": 1,
    "repository": REPO,
    "platform": "linux/amd64",
    "commit": COMMIT,
    "tree": "c" * 40,
    "publicationComplete": True,
    "pending": {},
    "images": {"portal": {"digest": DIGEST, "pullReference": PULL, "verified": True}},
}


class ProductionAdmissionTest(unittest.TestCase):
    def admit(self, *, result="DEPLOYED", image=PULL, state="success", draft=False):
        body = json.dumps(MANIFEST)
        release = {
            "tag_name": TAG,
            "draft": draft,
            "prerelease": False,
            "immutable": True,
            "assets": [
                {
                    "name": "images-manifest.json",
                    "digest": "sha256:" + hashlib.sha256(body.encode()).hexdigest(),
                }
            ],
        }
        deployment = {
            "id": 1,
            "sha": COMMIT,
            "environment": "dev",
            "task": "deploy:unattended",
            "creator": {"login": "github-actions[bot]"},
            "payload": {
                "run": 2,
                "attempt": 1,
                "receipt_id": f"{COMMIT}-2-1",
                "images": [image],
                "result": result,
            },
        }
        status = {
            "state": state,
            "description": "DEPLOYED",
            "creator": {"login": "github-actions[bot]"},
        }
        commands = r"""
gh() {
  case "$*" in
    *compare*) echo identical ;;
    *releases/tags*) printf '%s' "$FIXTURE_RELEASE" ;;
    'release download '*) printf '%s' "$FIXTURE_MANIFEST" > "${@: -1}/images-manifest.json" ;;
    *deployments/1/statuses*) printf '%s' "$FIXTURE_STATUS" ;;
    *deployments*) printf '%s' "$FIXTURE_DEPLOYMENTS" ;;
    *) return 3 ;;
  esac
}
git() {
  case "$1" in
    ls-remote) printf '%s\trefs/tags/%s\n' "$FIXTURE_COMMIT" "$FIXTURE_TAG" ;;
    cat-file) return 0 ;;
    rev-parse) echo "$FIXTURE_TREE" ;;
    show) echo '[{"image":"portal"}]' ;;
    *) return 3 ;;
  esac
}
export -f gh git
bash scripts/release/admit-production.sh "$FIXTURE_TAG" "$FIXTURE_COMMIT" "$1"
"""
        with tempfile.TemporaryDirectory() as directory:
            return subprocess.run(
                ["bash", "-c", commands, "fixture", directory],
                cwd=ROOT,
                env=dict(
                    os.environ,
                    GITHUB_REPOSITORY=REPO,
                    FIXTURE_TAG=TAG,
                    FIXTURE_COMMIT=COMMIT,
                    FIXTURE_TREE=MANIFEST["tree"],
                    FIXTURE_RELEASE=json.dumps(release),
                    FIXTURE_MANIFEST=body,
                    FIXTURE_DEPLOYMENTS=json.dumps([[deployment]]),
                    FIXTURE_STATUS=json.dumps([[status]]),
                ),
                capture_output=True,
                text=True,
                check=False,
            )

    def test_refuses_unhealthy_dev_deployment(self):
        for options in [{"result": "ROLLED_BACK"}, {"state": "failure"}]:
            with self.subTest(options=options):
                result = self.admit(**options)
                self.assertNotEqual(result.returncode, 0)
                self.assertRegex(
                    result.stderr, "No healthy unattended|successful health status"
                )

    def test_refuses_digest_mismatch(self):
        result = self.admit(image="ghcr.io/wasalx/portal@sha256:" + "d" * 64)
        self.assertNotEqual(result.returncode, 0)
        self.assertIn("dev image digests differ", result.stderr)

    def test_refuses_draft_release(self):
        result = self.admit(draft=True)
        self.assertNotEqual(result.returncode, 0)
        self.assertIn("immutable published stable release", result.stderr)

    def test_admits_matching_healthy_release(self):
        result = self.admit()
        self.assertEqual(result.returncode, 0, result.stderr)
        self.assertIn("matches healthy dev deployment 1", result.stdout)

    def test_host_demands_an_owner_approval_for_prod(self):
        run = {
            "id": 11,
            "run_attempt": 1,
            "head_repository": {"full_name": REPO},
            "head_branch": TAG,
            "head_sha": COMMIT,
            "path": KIT["WORKFLOW"],
            "event": "workflow_dispatch",
            "status": "completed",
            "conclusion": "success",
        }
        approval = {
            "state": "approved",
            "user": {"id": 7},
            "environments": [{"name": "prod"}],
        }
        approved = KIT["approved_release"]
        with patch.dict(
            approved.__globals__,
            github=lambda path: [approval] if path.endswith("/approvals") else run,
        ):
            self.assertEqual(approved(11, 7), (TAG, COMMIT))
            with self.assertRaisesRegex(ValueError, "owner approval is missing"):
                approved(11, 8)


class ProductionSnapshotTest(unittest.TestCase):
    def setUp(self):
        directory = tempfile.TemporaryDirectory()
        self.addCleanup(directory.cleanup)
        self.directory = Path(directory.name)
        self.data = self.directory / "disk"
        self.baseline = {"commit": "d" * 40, "images": [PULL], "marker": "before"}
        self.data.write_text(json.dumps(self.baseline))
        self.host = KIT["Host"](
            {
                "state_dir": directory.name,
                "disk_id": "synthetic-disk",
                "steps": dict.fromkeys(KIT["STEPS"], [sys.executable]),
                "step_timeout_seconds": 1,
            }
        )
        self.host.load()
        self.calls = []
        self.failure = None
        mock = patch.object(self.host, "step", side_effect=self.step)
        mock.start()
        self.addCleanup(mock.stop)

    def step(self, name, request, *, evidence=False):
        self.calls.append(name)
        if name == self.failure:
            raise ValueError(f"{name} failed")
        if name == "health":
            state = json.loads(self.data.read_text())
            if self.failure == "new-health" and state["commit"] == COMMIT:
                raise ValueError("new release unhealthy")
            return {"commit": state["commit"], "images": state["images"]}
        if name == "replace":
            self.data.write_text(
                json.dumps({"commit": COMMIT, "images": [PULL], "marker": "after"})
            )
            return None
        snapshot = self.directory / request["id"]
        if name == "snapshot":
            snapshot.write_bytes(self.data.read_bytes())
        if name in {"snapshot", "verify"}:
            checksum = hashlib.sha256(snapshot.read_bytes()).hexdigest()
            if name == "verify" and self.failure == "corrupt":
                checksum = "0" * 64
            return {**request, "sha256": checksum}
        if name == "restore":
            self.data.write_bytes(snapshot.read_bytes())
        if name == "delete":
            snapshot.unlink()
        return None

    def test_missing_or_unverified_snapshot_refuses_to_replace(self):
        for step, message in [
            ("snapshot", "snapshot failed"),
            ("verify", "verify failed"),
            ("corrupt", "integrity or identity could not be verified"),
        ]:
            with self.subTest(step=step):
                self.failure = step
                with self.assertRaisesRegex(ValueError, message):
                    self.host.deploy(11, TAG, MANIFEST)
                self.assertNotIn("replace", self.calls)
                self.assertNotIn("delete", self.calls)
                self.assertEqual(json.loads(self.data.read_text()), self.baseline)

    def test_unhealthy_deploy_restores_data_and_checks_previous_release(self):
        self.failure = "new-health"
        with self.assertRaisesRegex(ValueError, "previous release was restored"):
            self.host.deploy(11, TAG, MANIFEST)
        self.assertEqual(json.loads(self.data.read_text()), self.baseline)
        self.assertEqual(self.calls[-4:], ["health", "verify", "restore", "health"])
        self.host.load()
        self.assertIsNone(self.host.state["active"])

    def test_retention_keeps_two_and_manual_rollback_preserves_the_marker(self):
        for run in (11, 12, 13):
            self.host.deploy(run, TAG, MANIFEST)
        self.assertEqual(
            sorted(path.name for path in self.directory.glob("release-*")),
            ["release-12", "release-13"],
        )
        self.host.load()
        self.host.rollback()
        self.assertEqual(json.loads(self.data.read_text())["marker"], "after")
        self.assertTrue((self.directory / "release-13").exists())


if __name__ == "__main__":
    unittest.main()
