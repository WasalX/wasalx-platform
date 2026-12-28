#!/usr/bin/env python3
"""Run one unattended dev publication and deployment tick."""

import argparse
import fcntl
import io
import json
import os
from pathlib import Path
from runpy import run_path
from shutil import rmtree
import subprocess
import sys
from tempfile import TemporaryDirectory
from zipfile import BadZipFile, ZipFile


KIT = Path(__file__).resolve().parents[3]
NODE_BIN = KIT.parent / "node-v24.13.1-linux-x64/bin"
PULL = run_path(str(Path(__file__).with_name("pull-agent.py")))
REPO = PULL["REPO"]
ASSET = PULL["ASSET"]
ATTEMPT = "images-manifest-attempt.json"
DEV_COMPOSE = "dev-compose.json"
DEV_COMPOSE_PROVENANCE = "dev-compose-attestation"
DEV_COMPOSE_BUNDLE = "dev-compose.sigstore.json"
RUNS = "/actions/workflows/ci.yml/runs?status=success&branch=main&per_page=10"
TIER3_EVENTS = ("schedule", "workflow_dispatch")
TIER3_GATES = ["ci-gate", "code-scanning-gate"]
JOB_PAGE_SIZE = 100
MAX_JOB_PAGES = 10
LIMIT = 1024 * 1024
NATIVE_TIMEOUT = 18 * 3600
PRE_CUTOVER_ATTEMPTS = 3
CANDIDATE_ID = r"[0-9a-f]{40}-[1-9][0-9]*-[1-9][0-9]*"
COMMAND_ERRORS = (subprocess.SubprocessError, OSError, ValueError)
GATE_ERRORS = (ValueError, KeyError, TypeError, BadZipFile, PULL["Pending"])
PREPARED = b"DEV_DEPLOY_PREPARED"
RETRYABLE = b"DEV_DEPLOY_RETRYABLE"
ENV_REFUSED = b"DEV_DEPLOY_ENV_REFUSED"
INSTALL_RECEIPTS = {
    ENV_REFUSED: "DEPLOY_FAILED",
    b"DEV_DEPLOY_HEALTHY": "DEPLOYED",
    b"DEV_DEPLOY_GATE_FAILED": "GATE_FAILED",
}
RECOVERY_RECEIPTS = {
    ENV_REFUSED: "DEPLOY_FAILED",
    b"DEV_DEPLOY_HEALTHY": "DEPLOYED",
    b"DEV_DEPLOY_RESTORED": "ROLLED_BACK",
    b"DEV_DEPLOY_UNCHANGED": "DEPLOY_FAILED",
}


def record(path, data):
    PULL["durable_replace"](path, PULL["json_bytes"](data))


def command(args, work, timeout, *, env=None):
    fixed = PULL["command_env"](work)
    environment = fixed | (env or {})
    environment["PATH"] = f"{NODE_BIN}:{fixed['PATH']}"
    return subprocess.check_output(
        args,
        cwd=work,
        env=environment,
        stdin=subprocess.DEVNULL,
        timeout=timeout,
    )


def green_main_ci_runs(api, event, commit=None):
    path = f"{RUNS}&event={event}"
    if commit is not None:
        path += f"&head_sha={PULL['object_sha'](commit)}"
    runs = [
        run
        for run in api.json(path)["workflow_runs"]
        if run["event"] == event
        and run["status"] == "completed"
        and run["conclusion"] == "success"
        and run["head_branch"] == "main"
        and run["path"] == ".github/workflows/ci.yml"
        and run["head_repository"]["full_name"] == REPO
        and (commit is None or run["head_sha"] == commit)
    ]
    PULL["require"](all(PULL["positive_int"](run["run_number"]) for run in runs))
    return runs


def tier3_runs(api, commit=None):
    return sorted(
        (
            run
            for event in TIER3_EVENTS
            for run in green_main_ci_runs(api, event, commit)
        ),
        key=lambda run: run["run_number"],
        reverse=True,
    )


def tier3_attempt_passed(api, run, commit):
    run_id, attempt = run["id"], run["run_attempt"]
    PULL["require"](PULL["positive_int"](run_id) and PULL["positive_int"](attempt))
    path = f"/actions/runs/{run_id}/attempts/{attempt}/jobs?per_page={JOB_PAGE_SIZE}"
    response = api.json(path)
    total, jobs = response["total_count"], response["jobs"]
    PULL["require"](
        type(total) is int
        and 0 <= total <= MAX_JOB_PAGES * JOB_PAGE_SIZE
        and isinstance(jobs, list)
    )
    for offset in range(JOB_PAGE_SIZE, total, JOB_PAGE_SIZE):
        page = api.json(f"{path}&page={1 + offset // JOB_PAGE_SIZE}")
        PULL["require"](page["total_count"] == total and isinstance(page["jobs"], list))
        jobs = jobs + page["jobs"]
    PULL["require"](len(jobs) == total)
    gates = [job for job in jobs if job["name"] in TIER3_GATES]
    return sorted(job["name"] for job in gates) == TIER3_GATES and all(
        job["head_sha"] == commit
        and job["status"] == "completed"
        and job["conclusion"] == "success"
        for job in gates
    )


def qualified_tier3_run(api, commit):
    return next(
        (
            run
            for run in tier3_runs(api, commit)
            if tier3_attempt_passed(api, run, commit)
        ),
        None,
    )


def latest(api, baseline=None):
    candidates = {}
    for run in tier3_runs(api):
        commit = PULL["object_sha"](run["head_sha"])
        candidates.setdefault(commit, []).append(run)
    for commit, runs in candidates.items():
        if commit == baseline:
            break
        if baseline is not None and not forward(api, baseline, commit):
            continue
        if not any(tier3_attempt_passed(api, run, commit) for run in runs):
            continue
        pushes = green_main_ci_runs(api, "push", commit)
        if pushes:
            return commit, max(pushes, key=lambda run: run["run_number"])
    return None


def forward(api, previous, commit):
    if previous == commit:
        return False
    comparison = api.json(f"/compare/{previous}...{commit}?per_page=1")
    PULL["require"](comparison["status"] in {"ahead", "behind"})
    base = comparison["base_commit"]["sha"]
    return comparison["status"] == "ahead" and base == previous


def verified_archive(raw, artifact_digest):
    if len(raw) > LIMIT or PULL["content_digest"](raw) != artifact_digest:
        raise ValueError("publication artifact digest mismatch")
    return ZipFile(io.BytesIO(raw))


def manifest_archive(raw, artifact_digest, source, work=None):
    with verified_archive(raw, artifact_digest) as archive:
        files = archive.infolist()
        members = sorted(entry.filename for entry in files)
        if members not in (
            sorted((ASSET, ATTEMPT)),
            sorted((ASSET, ATTEMPT, DEV_COMPOSE)),
        ):
            raise ValueError("publication artifact members mismatch")
        if any(entry.file_size > LIMIT for entry in files):
            raise ValueError("publication artifact member too large")
        manifest = archive.read(ASSET)
        binding = json.loads(archive.read(ATTEMPT))
        compose = archive.read(DEV_COMPOSE) if DEV_COMPOSE in members else None
    expected = {
        "runId": str(source["run"]),
        "runAttempt": str(source["attempt"]),
        "manifestSha256": PULL["content_digest"](manifest),
    }
    if compose is not None:
        expected["composeSha256"] = PULL["content_digest"](compose)
        envelope = json.loads(compose)
        if (envelope["commit"], envelope["tree"], envelope["manifestDigest"]) != (
            source["commit"],
            source["tree"],
            expected["manifestSha256"],
        ):
            raise ValueError("DEV Compose publication identity mismatch")
    if binding != expected:
        raise ValueError("publication attempt mismatch")
    inventory = json.loads(manifest)
    if (
        inventory["commit"] != source["commit"]
        or inventory["tree"] != source["tree"]
        or inventory["publicationComplete"] is not True
        or "verifiedProvenance" in inventory
    ):
        raise ValueError("publication identity or completeness mismatch")
    if work is not None and compose is not None:
        PULL["durable_replace"](work / DEV_COMPOSE, compose)
    return manifest


def download_artifact(api, run, work, token, name):
    artifacts = api.json(f"/actions/runs/{run}/artifacts?name={name}")
    if not artifacts["artifacts"]:
        raise ValueError(f"missing {name} artifact")
    (artifact,) = artifacts["artifacts"]
    PULL["require"](
        artifacts["total_count"] == 1
        and artifact["name"] == name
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
    return raw, artifact["digest"]


def fetch_manifest(api, source, work, token):
    raw, digest = download_artifact(api, source["run"], work, token, "images-manifest")
    with TemporaryDirectory(dir=work) as directory:
        staging = Path(directory)
        manifest = manifest_archive(raw, digest, source, staging)
        subject = staging / DEV_COMPOSE
        if subject.is_file():
            verify_compose(api, source, staging, token)
            PULL["durable_replace"](work / DEV_COMPOSE, subject.read_bytes())
        else:
            (work / DEV_COMPOSE).unlink(missing_ok=True)
    return manifest


def verify_compose(api, source, staging, token):
    raw, digest = download_artifact(
        api, source["run"], staging, token, DEV_COMPOSE_PROVENANCE
    )
    bundle = staging / DEV_COMPOSE_BUNDLE
    with verified_archive(raw, digest) as archive:
        (entry,) = archive.infolist()
        if entry.filename != DEV_COMPOSE_BUNDLE or entry.file_size > LIMIT:
            raise ValueError("invalid DEV Compose attestation archive")
        PULL["durable_replace"](bundle, archive.read(entry))
    try:
        command(
            [
                "bash",
                "-c",
                'source "$1" && shift && verify_published_subject "$@"',
                "verify",
                KIT / "scripts/release/image-manifest.sh",
                staging / DEV_COMPOSE,
                source["commit"],
                "--bundle",
                bundle,
                "--deny-self-hosted-runners",
            ],
            staging,
            45,
            env={"GH_TOKEN": token, "GITHUB_REPOSITORY": REPO},
        )
    except subprocess.CalledProcessError as error:
        if error.returncode != os.EX_DATAERR:
            raise
        raise ValueError("invalid DEV Compose attestation") from error


def verify_manifest(work, source, token):
    # The release and dev use the same repository, workflow, ref and digest policy.
    try:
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
            1380,  # Two 30-second checks for each of 21 images, plus two minutes.
            env={"GH_TOKEN": token, "GITHUB_REPOSITORY": REPO},
        )
    except subprocess.CalledProcessError as error:
        if error.returncode != os.EX_DATAERR:
            raise
        raise ValueError("invalid image reference or attestation") from error
    path = work / ASSET
    PULL["durable_replace"](path, raw)
    try:
        refs = command(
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
    except subprocess.CalledProcessError as error:
        raise ValueError("verified image manifest is invalid") from error
    return sorted(json.loads(refs))


class Deployment:
    def __init__(self, api, state, driver, token, baseline, clock=PULL["stamp"]):
        self.api, self.state, self.driver = api, state, driver
        self.token, self.clock = token, clock
        self.baseline = baseline
        self.active = state / "active.json"
        self.good = state / "last-good.json"
        self.retry = state / "retry.json"
        self.records = state / "records"
        self.records.mkdir(mode=0o700, exist_ok=True)

    def finish(self, candidate, result):
        path = self.records / f"{candidate['id']}.json"
        if not path.exists():
            record(path, {**candidate, "result": result, "observedAt": self.clock()})
        if result == "DEPLOYED":
            record(self.good, {"commit": candidate["commit"], "id": candidate["id"]})
        counts = self.retry_counts()
        if candidate["id"] in counts:
            del counts[candidate["id"]]
            record(self.retry, counts)
        if result != "RECOVERY_REQUIRED" and self.active.exists():
            self.active.unlink()
        print(result, flush=True)

    def retry_counts(self):
        counts = json.loads(self.retry.read_bytes()) if self.retry.exists() else {}
        PULL["require"](isinstance(counts, dict))
        if counts.keys() == {"id", "attempts"}:
            PULL["require"](PULL["matches"](CANDIDATE_ID, counts["id"]))
            counts = {counts["id"]: counts["attempts"]}
        PULL["require"](
            all(
                PULL["matches"](CANDIDATE_ID, identifier)
                and PULL["positive_int"](attempts)
                and attempts < PRE_CUTOVER_ATTEMPTS
                for identifier, attempts in counts.items()
            )
        )
        return counts

    def retry_pre_cutover(self, candidate):
        counts = self.retry_counts()
        attempts = counts.get(candidate["id"], 0) + 1
        # Persist the outcome before updating the count or clearing the active install.
        record(self.active, {**candidate, "preCutoverFailures": attempts})
        self.complete_retry(candidate, attempts, counts)

    def complete_retry(self, candidate, attempts, counts):
        identifier = candidate["id"]
        previous = counts.get(identifier, 0)
        PULL["require"](
            PULL["matches"](CANDIDATE_ID, identifier)
            and PULL["positive_int"](attempts)
            and attempts in (previous, previous + 1)
            and attempts <= PRE_CUTOVER_ATTEMPTS
        )
        if attempts == PRE_CUTOVER_ATTEMPTS:
            self.finish(candidate, "DEPLOY_FAILED")
        else:
            if attempts != previous:
                counts[identifier] = attempts
                record(self.retry, counts)
            self.active.unlink()
            print("DEPLOY_FAILED", flush=True)

    def invoke(self, action, candidate):
        work = self.state / candidate["id"]
        try:
            args = [self.driver, action, work, "--target", "dev"]
            return command(args, work, NATIVE_TIMEOUT).strip()
        except subprocess.CalledProcessError as error:
            if error.returncode == 75 and (error.output or b"").strip() == ENV_REFUSED:
                return ENV_REFUSED
            return None
        except COMMAND_ERRORS:
            return None

    def recover(self, candidate):
        receipt = self.invoke("recover", candidate)
        outcome = RECOVERY_RECEIPTS.get(receipt, "RECOVERY_REQUIRED")
        self.finish(candidate, outcome)

    def cleanup_work(self):
        active = None
        if self.active.exists():
            active = json.loads(self.active.read_bytes())["id"]
            PULL["require"](PULL["matches"](CANDIDATE_ID, active))
        good = {"commit": self.baseline}
        if self.good.exists():
            good = json.loads(self.good.read_bytes())
        commit = PULL["object_sha"](good["commit"])
        folders = []
        for path in self.state.iterdir():
            if path.is_symlink() or not path.is_dir():
                continue
            if PULL["matches"](CANDIDATE_ID, path.name):
                folders.append(path)
        last_good = good.get("id")
        if last_good is not None:
            valid_id = PULL["matches"](CANDIDATE_ID, last_good)
            PULL["require"](valid_id and last_good.startswith(f"{commit}-"))
        else:
            # Older journals and manual recovery may record only the commit.
            deployed = []
            for folder in folders:
                if not folder.name.startswith(f"{commit}-"):
                    continue
                receipt = self.records / f"{folder.name}.json"
                if not receipt.is_file():
                    continue
                if json.loads(receipt.read_bytes())["result"] == "DEPLOYED":
                    deployed.append(folder.name)
            last_good = max(
                deployed,
                key=lambda identifier: tuple(map(int, identifier.split("-")[1:])),
                default=None,
            )
        for path in folders:
            if path.name not in (active, last_good):
                rmtree(path)

    def tick(self):
        try:
            self.deploy()
        finally:
            self.cleanup_work()

    def deploy(self, *, prepare_only=False):
        if self.active.exists():
            if prepare_only:
                raise ValueError("deployment recovery is active")
            candidate = json.loads(self.active.read_bytes())
            retry_recorded = "preCutoverFailures" in candidate
            attempts = candidate.pop("preCutoverFailures", None)
            path = self.records / f"{candidate['id']}.json"
            if path.exists():
                outcome = json.loads(path.read_bytes())["result"]
                if outcome != "RECOVERY_REQUIRED":
                    self.finish(candidate, outcome)
            elif retry_recorded:
                self.complete_retry(candidate, attempts, self.retry_counts())
            else:
                self.recover(candidate)
            return
        current = self.baseline
        if self.good.exists():
            current = PULL["object_sha"](json.loads(self.good.read_bytes())["commit"])
        selected = latest(self.api, None if prepare_only else current)
        if selected is None:
            return
        commit, run = selected
        run_id, attempt = run["id"], run["run_attempt"]
        PULL["require"](PULL["positive_int"](run_id) and PULL["positive_int"](attempt))
        identifier = f"{commit}-{run_id}-{attempt}"
        receipt = self.records / f"{identifier}.json"
        if prepare_only:
            if commit != self.baseline:
                raise ValueError(
                    "approved baseline is not the latest qualified publication"
                )
        elif receipt.exists():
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
            if prepare_only:
                raise
            self.finish(candidate, "GATE_FAILED")
            return
        candidate["manifestDigest"] = PULL["content_digest"](manifest.read_bytes())
        if (work / DEV_COMPOSE).is_file():
            candidate["publishedManifestDigest"] = PULL["content_digest"](raw)
            candidate["composeDigest"] = PULL["content_digest"](
                (work / DEV_COMPOSE).read_bytes()
            )
        record(work / "candidate.json", candidate)
        if self.invoke("prepare", candidate) != PREPARED:
            if prepare_only:
                raise ValueError("baseline preparation failed")
            self.finish(candidate, "DEPLOY_FAILED")
            return
        if prepare_only:
            print(identifier, flush=True)
            return
        # Preparation cannot start a native lease. Journal only admitted installs.
        record(self.active, candidate)
        receipt = self.invoke("install", candidate)
        if receipt == RETRYABLE:
            self.retry_pre_cutover(candidate)
        elif outcome := INSTALL_RECEIPTS.get(receipt):
            self.finish(candidate, outcome)
        else:
            self.recover(candidate)


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--driver", required=True, type=Path)
    parser.add_argument("--token-file", required=True, type=Path)
    parser.add_argument("--baseline-file", required=True, type=Path)
    parser.add_argument(
        "--prepare-only",
        action="store_true",
        help="prepare the approved first baseline without deployment",
    )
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
            deployment = Deployment(
                PULL["GitHub"](), state, args.driver, token, baseline
            )
            if args.prepare_only:
                deployment.deploy(prepare_only=True)
            else:
                deployment.tick()
    except COMMAND_ERRORS + (TypeError, KeyError, PULL["Pending"], PULL["RateLimit"]):
        print("DEV_DISCOVERY_FAILED", file=sys.stderr)
        return 1
    return 0


if __name__ == "__main__":
    sys.exit(main())
