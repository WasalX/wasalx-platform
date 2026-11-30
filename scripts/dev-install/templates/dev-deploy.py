#!/usr/bin/env python3
"""Run one unattended dev publication and deployment tick."""

import argparse
import fcntl
import io
import json
import os
from pathlib import Path
from runpy import run_path
import subprocess
import sys
from time import time
from urllib.error import URLError
from zipfile import BadZipFile, ZipFile


KIT = Path(__file__).resolve().parents[3]
PULL = run_path(str(Path(__file__).with_name("pull-agent.py")))
REPO = PULL["REPO"]
ASSET = PULL["ASSET"]
ATTEMPT = "images-manifest-attempt.json"
RUNS = "/actions/workflows/ci.yml/runs?status=success&event=push&branch=main&per_page=5"
LIMIT = 1024 * 1024
COMMAND_ERRORS = (subprocess.SubprocessError, OSError, ValueError)
GATE_ERRORS = COMMAND_ERRORS + (KeyError, TypeError, BadZipFile, PULL["Pending"])


def record(path, data):
    PULL["durable_replace"](path, PULL["json_bytes"](data))


def command(args, work, timeout, *, env=None):
    return subprocess.check_output(
        args,
        cwd=work,
        env=PULL["command_env"](work) | (env or {}),
        stdin=subprocess.DEVNULL,
        timeout=timeout,
    )


def latest(api):
    runs = [
        run
        for run in api.json(RUNS)["workflow_runs"]
        if run["status"] == "completed"
        and run["conclusion"] == "success"
        and run["event"] == "push"
        and run["head_branch"] == "main"
        and run["path"] == ".github/workflows/ci.yml"
        and run["head_repository"]["full_name"] == REPO
    ]
    if not runs:
        return None
    PULL["require"](all(PULL["positive_int"](run["run_number"]) for run in runs))
    run = max(runs, key=lambda item: item["run_number"])
    return PULL["object_sha"](run["head_sha"]), run


def forward(api, previous, commit):
    if previous == commit:
        return False
    comparison = api.json(f"/compare/{previous}...{commit}?per_page=1")
    PULL["require"](comparison["status"] in {"ahead", "behind"})
    base = comparison["base_commit"]["sha"]
    return comparison["status"] == "ahead" and base == previous


def manifest_archive(raw, artifact_digest, source):
    if len(raw) > LIMIT or PULL["content_digest"](raw) != artifact_digest:
        raise ValueError("publication artifact digest mismatch")
    with ZipFile(io.BytesIO(raw)) as archive:
        files = archive.infolist()
        if sorted(entry.filename for entry in files) != sorted((ASSET, ATTEMPT)):
            raise ValueError("publication artifact members mismatch")
        if any(entry.file_size > LIMIT for entry in files):
            raise ValueError("publication artifact member too large")
        manifest = archive.read(ASSET)
        binding = json.loads(archive.read(ATTEMPT))
    if binding != {
        "runId": str(source["run"]),
        "runAttempt": str(source["attempt"]),
        "manifestSha256": PULL["content_digest"](manifest),
    }:
        raise ValueError("publication attempt mismatch")
    inventory = json.loads(manifest)
    if (
        inventory["commit"] != source["commit"]
        or inventory["tree"] != source["tree"]
        or inventory["publicationComplete"] is not True
        or "verifiedProvenance" in inventory
    ):
        raise ValueError("publication identity or completeness mismatch")
    return manifest


def fetch_manifest(api, source, work, token):
    run = source["run"]
    artifacts = api.json(f"/actions/runs/{run}/artifacts?name=images-manifest")
    (artifact,) = artifacts["artifacts"]
    PULL["require"](
        artifacts["total_count"] == 1
        and artifact["name"] == "images-manifest"
        and artifact["expired"] is False
        and PULL["positive_int"](artifact["id"])
        and PULL["matches"](PULL["DIGEST"], artifact["digest"])
        and PULL["positive_int"](artifact["size_in_bytes"])
        and artifact["size_in_bytes"] <= LIMIT
    )
    raw = command(
        ["gh", "api", f"repos/{REPO}/actions/artifacts/{artifact['id']}/zip"],
        work,
        45,
        env={"GH_TOKEN": token},
    )
    return manifest_archive(raw, artifact["digest"], source)


def verify_manifest(work, source, token):
    # The release and dev use the same repository, workflow, ref and digest policy.
    raw = command(
        [
            "bash",
            "-c",
            'source "$1"; attest_release_manifest "$2" "$3"',
            "verify",
            KIT / "scripts/release/image-manifest.sh",
            work / ASSET,
            source["commit"],
        ],
        work,
        750,
        env={"GH_TOKEN": token, "GITHUB_REPOSITORY": REPO},
    )
    path = work / ASSET
    PULL["durable_replace"](path, raw)
    refs = json.loads(
        command(
            [
                "node",
                KIT / "scripts/dev-install/pull-verify.mjs",
                path,
                source["commit"],
                source["tree"],
                "--verified-provenance",
            ],
            work,
            30,
        )
    )
    return sorted(refs)


class Deployment:
    def __init__(self, api, state, driver, token, baseline, clock=PULL["stamp"]):
        self.api, self.state, self.driver = api, state, driver
        self.token, self.clock = token, clock
        self.baseline = baseline
        self.active = state / "active.json"
        self.good = state / "last-good.json"
        self.records = state / "records"
        self.records.mkdir(mode=0o700, exist_ok=True)

    def finish(self, candidate, result):
        path = self.records / f"{candidate['id']}.json"
        if not path.exists():
            record(path, {**candidate, "result": result, "observedAt": self.clock()})
        if result == "DEPLOYED":
            record(self.good, {"commit": candidate["commit"]})
        if result != "RECOVERY_REQUIRED" and self.active.exists():
            self.active.unlink()
        print(path.read_text(encoding="utf-8"), flush=True)

    def invoke(self, action, candidate):
        work = self.state / candidate["id"]
        try:
            return command([self.driver, action, work], work, 14_400).strip()
        except COMMAND_ERRORS:
            return None

    def recover(self, candidate):
        receipt = self.invoke("recover", candidate)
        outcome = {
            b"DEV_DEPLOY_HEALTHY": "DEPLOYED",
            b"DEV_DEPLOY_RESTORED": "ROLLED_BACK",
            b"DEV_DEPLOY_UNCHANGED": "DEPLOY_FAILED",
        }.get(receipt, "RECOVERY_REQUIRED")
        self.finish(candidate, outcome)

    def tick(self):
        if self.active.exists():
            candidate = json.loads(self.active.read_bytes())
            path = self.records / f"{candidate['id']}.json"
            if path.exists():
                outcome = json.loads(path.read_bytes())["result"]
                if outcome != "RECOVERY_REQUIRED":
                    self.finish(candidate, outcome)
            else:
                self.recover(candidate)
            return
        selected = latest(self.api)
        if selected is None:
            return
        commit, run = selected
        run_id, attempt = run["id"], run["run_attempt"]
        PULL["require"](PULL["positive_int"](run_id) and PULL["positive_int"](attempt))
        current = self.baseline
        if self.good.exists():
            current = json.loads(self.good.read_bytes())["commit"]
        identifier = f"{commit}-{run_id}-{attempt}"
        receipt = self.records / f"{identifier}.json"
        if receipt.exists() or not forward(self.api, current, commit):
            return
        candidate = {
            "version": 1,
            "id": identifier,
            "commit": commit,
            "previousCommit": current,
            "run": run_id,
            "attempt": attempt,
            "images": [],
        }
        work = self.state / identifier
        manifest = work / ASSET
        work.mkdir(mode=0o700, exist_ok=True)
        try:
            candidate["tree"] = PULL["main_tree"](self.api, commit)
            PULL["require_publication_job"](self.api, run, commit)
            raw = fetch_manifest(self.api, candidate, work, self.token)
            PULL["durable_replace"](manifest, raw)
            candidate["images"] = verify_manifest(work, candidate, self.token)
        except GATE_ERRORS:
            self.finish(candidate, "GATE_FAILED")
            return
        candidate["manifestDigest"] = PULL["content_digest"](manifest.read_bytes())
        record(work / "candidate.json", candidate)
        # Journal intent before handing over to the local installer. An interrupted
        # tick asks the same driver for recovery before it can select another build.
        record(self.active, candidate)
        receipt = self.invoke("install", candidate)
        if receipt == b"DEV_DEPLOY_HEALTHY":
            self.finish(candidate, "DEPLOYED")
        elif receipt == b"DEV_DEPLOY_GATE_FAILED":
            self.finish(candidate, "GATE_FAILED")
        else:
            self.recover(candidate)


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--driver", required=True, type=Path)
    parser.add_argument("--token-file", required=True, type=Path)
    parser.add_argument("--baseline-file", required=True, type=Path)
    args = parser.parse_args()
    os.umask(0o077)
    try:
        state = Path(os.environ["STATE_DIRECTORY"])
        token = args.token_file.read_text().strip()
        baseline = PULL["object_sha"](args.baseline_file.read_text().strip())
        if not args.driver.is_absolute() or not token:
            raise ValueError("missing driver or read credential")
        with (state / "tick.lock").open("a") as lock:
            try:
                fcntl.flock(lock, fcntl.LOCK_EX | fcntl.LOCK_NB)
            except BlockingIOError:
                return 0
            budget = state / "backoff-until"
            if budget.exists() and time() < int(budget.read_text()):
                return 0
            try:
                Deployment(PULL["GitHub"](), state, args.driver, token, baseline).tick()
            except PULL["RateLimit"] as error:
                PULL["durable_replace"](budget, str(error.until).encode())
                print("RATE_LIMIT", file=sys.stderr, flush=True)
    except (OSError, ValueError, TypeError, KeyError, PULL["Pending"], URLError):
        print("DEV_DISCOVERY_FAILED", file=sys.stderr)
        return 1
    return 0


if __name__ == "__main__":
    sys.exit(main())
