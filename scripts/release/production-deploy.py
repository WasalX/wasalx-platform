"""Run a GitHub-approved deployment on the production host."""

import argparse
import fcntl
import json
import os
import re
import subprocess
import tempfile
from pathlib import Path

ROOT = Path(__file__).resolve().parents[2]
REPO = "WasalX/wasalx-platform"
WORKFLOW = ".github/workflows/production-deploy.yml"
STEPS = ("health", "snapshot", "verify", "replace", "restore", "delete")
COMMIT = re.compile(r"[0-9a-f]{40}")
DIGEST = re.compile(r"[0-9a-f]{64}")
TAG = re.compile(r"v(0|[1-9][0-9]*)\.(0|[1-9][0-9]*)\.(0|[1-9][0-9]*)")


def github(path):
    return json.loads(
        subprocess.check_output(["gh", "api", f"repos/{REPO}/{path}"], timeout=30)
    )


def approved_release(run_id, reviewer_id):
    endpoint = f"actions/runs/{run_id}"
    run = github(endpoint)
    tag, commit = run["head_branch"], run["head_sha"]
    if (
        run["id"] != run_id
        or run["run_attempt"] != 1
        or run["head_repository"]["full_name"] != REPO
        or run["path"].split("@", 1)[0] != WORKFLOW
        or run["event"] != "workflow_dispatch"
        or run["status"] != "completed"
        or run["conclusion"] != "success"
        or not TAG.fullmatch(tag)
        or not COMMIT.fullmatch(commit)
    ):
        raise ValueError(
            "Expected a successful production authorization for a stable tag"
        )
    if not any(
        approval["state"] == "approved"
        and approval["user"]["id"] == reviewer_id
        and any(env["name"] == "prod" for env in approval["environments"])
        for approval in github(f"{endpoint}/approvals")
    ):
        raise ValueError("The production owner approval is missing")
    return tag, commit


def private_path(path):
    info = path.stat()
    if info.st_uid != os.geteuid() or info.st_mode & 0o077:
        raise ValueError(
            "Production configuration and state must be private to the operator"
        )
    return path


class Host:
    def __init__(self, config):
        self.directory = private_path(Path(config["state_dir"]).resolve(strict=True))
        self.file = self.directory / "state.json"
        self.disk = config["disk_id"]
        self.steps = config["steps"]
        self.timeout = config["step_timeout_seconds"]
        if (
            not isinstance(self.disk, str)
            or not self.disk
            or set(self.steps) != set(STEPS)
            or type(self.timeout) is not int
            or self.timeout <= 0
            or any(
                not isinstance(argv, list)
                or not argv
                or not all(isinstance(arg, str) for arg in argv)
                or not Path(argv[0]).is_absolute()
                or not os.access(argv[0], os.X_OK)
                for argv in self.steps.values()
            )
        ):
            raise ValueError(
                "Invalid production disk, host steps or timeout configuration"
            )

    def load(self):
        if self.file.exists():
            self.state = json.loads(private_path(self.file).read_bytes())
        else:
            self.state = {
                "lastRun": 0,
                "active": None,
                "rollback": None,
                "snapshots": [],
            }
        for row in self.state["snapshots"]:
            self.check_snapshot(row["snapshot"], row["snapshot"]["id"])

    def save(self):
        with tempfile.NamedTemporaryFile(
            mode="w", dir=self.directory, delete=False
        ) as handle:
            temporary = Path(handle.name)
            json.dump(self.state, handle)
            handle.flush()
            os.fsync(handle.fileno())
        temporary.replace(self.file)
        directory = os.open(self.directory, os.O_RDONLY)
        try:
            os.fsync(directory)
        finally:
            os.close(directory)

    def step(self, name, request, *, evidence=False):
        result = subprocess.run(
            self.steps[name],
            input=json.dumps(request),
            stdout=subprocess.PIPE if evidence else subprocess.DEVNULL,
            text=True,
            timeout=self.timeout,
            check=False,
            env={
                key: value
                for key, value in os.environ.items()
                if key not in {"GH_TOKEN", "GITHUB_TOKEN"}
            },
        )
        if result.returncode:
            raise ValueError(f"Production host step {name} failed")
        if evidence:
            return json.loads(result.stdout)
        return None

    def health(self, expected=None):
        actual = self.step("health", expected or {}, evidence=True)
        if (
            set(actual) != {"commit", "images"}
            or not COMMIT.fullmatch(actual["commit"])
            or not isinstance(actual["images"], list)
            or not actual["images"]
            or not all(isinstance(image, str) for image in actual["images"])
        ):
            raise ValueError("Production health lacks the installed release identity")
        actual["images"].sort()
        if expected is not None and actual != expected:
            raise ValueError("Production health reports a different release identity")
        return actual

    def check_snapshot(self, snapshot, snapshot_id):
        if (
            set(snapshot) != {"id", "disk", "sha256"}
            or snapshot["id"] != snapshot_id
            or snapshot["disk"] != self.disk
            or not DIGEST.fullmatch(snapshot["sha256"])
        ):
            raise ValueError("Production snapshot identity or checksum is invalid")

    def verify(self, snapshot):
        inspected = self.step("verify", snapshot, evidence=True)
        if inspected != snapshot:
            raise ValueError(
                "Production snapshot integrity or identity could not be verified"
            )

    def prune(self):
        while len(self.state["snapshots"]) > 2:
            row = self.state["snapshots"][0]
            if row in (self.state["active"], self.state["rollback"]):
                raise ValueError("Snapshot retention would delete a rollback snapshot")
            self.step("delete", row["snapshot"])
            del self.state["snapshots"][0]
            self.save()

    def deploy(self, run_id, tag, manifest):
        if self.state["active"] is not None:
            raise ValueError(
                "Restore and verify the interrupted production deployment first"
            )
        if run_id <= self.state["lastRun"]:
            raise ValueError("Production authorization was already used or superseded")
        previous = self.health()
        identity = {
            "commit": manifest["commit"],
            "images": sorted(
                row["pullReference"] for row in manifest["images"].values()
            ),
        }
        snapshot_id = f"release-{run_id}"
        snapshot = self.step(
            "snapshot", {"id": snapshot_id, "disk": self.disk}, evidence=True
        )
        self.check_snapshot(snapshot, snapshot_id)
        self.verify(snapshot)
        row = {"snapshot": snapshot, "previous": previous, "run": run_id, "tag": tag}
        self.state["snapshots"].append(row)
        self.state.update(active=row, lastRun=run_id)
        self.save()

        try:
            self.step("replace", {"tag": tag, "manifest": manifest})
            self.health(identity)
        except (ValueError, OSError, TypeError, KeyError, subprocess.SubprocessError):
            self.rollback()
            raise ValueError(
                "Production replacement failed and the previous release was restored"
            ) from None

        self.state.update(active=None, rollback=row)
        self.save()
        self.prune()
        print(f"DEPLOYED {tag} {identity['commit']} authorization={run_id}")

    def rollback(self):
        row = self.state["active"] or self.state["rollback"]
        if row is None or row not in self.state["snapshots"]:
            raise ValueError("No verified production rollback snapshot is recorded")
        self.state["active"] = row
        self.save()
        self.verify(row["snapshot"])
        self.step("restore", row["snapshot"])
        self.health(row["previous"])
        self.state.update(active=None, rollback=None)
        self.save()
        self.prune()
        print(f"RESTORED {row['previous']['commit']} authorization={row['run']}")


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--config", type=Path, required=True)
    commands = parser.add_subparsers(dest="operation", required=True)
    commands.add_parser("apply").add_argument("run", type=int)
    commands.add_parser("rollback")
    args = parser.parse_args()
    try:
        config = json.loads(private_path(args.config).read_bytes())
        host = Host(config)
        with (host.directory / "deploy.lock").open("a") as lock:
            fcntl.flock(lock, fcntl.LOCK_EX | fcntl.LOCK_NB)
            host.load()
            if args.operation == "rollback":
                host.rollback()
                return
            reviewer = config["reviewer_id"]
            if type(reviewer) is not int or reviewer <= 0 or args.run <= 0:
                raise ValueError(
                    "A production owner and authorization run are required"
                )
            tag, commit = approved_release(args.run, reviewer)
            with tempfile.TemporaryDirectory() as directory:
                subprocess.run(
                    [
                        "bash",
                        "scripts/release/admit-production.sh",
                        tag,
                        commit,
                        directory,
                    ],
                    cwd=ROOT,
                    env=dict(os.environ, GITHUB_REPOSITORY=REPO),
                    check=True,
                    timeout=120,
                )
                manifest = json.loads(
                    (Path(directory) / "images-manifest.json").read_bytes()
                )
                host.deploy(args.run, tag, manifest)
    except (
        ValueError,
        OSError,
        TypeError,
        KeyError,
        subprocess.SubprocessError,
    ) as error:
        parser.exit(1, f"Production operation stopped: {error}\n")


if __name__ == "__main__":
    main()
