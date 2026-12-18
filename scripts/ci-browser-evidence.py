"""Stage required browser captures and budget qualification evidence delivery."""

import json
import os
import sys
from datetime import datetime, timezone
from pathlib import Path
from urllib.request import Request, urlopen
from zipfile import ZipFile


def output(key, value):
    with open(os.environ["GITHUB_OUTPUT"], "a", encoding="utf-8") as stream:
        print(f"{key}={value}", file=stream)


def record_start():
    job_id = int(os.environ["CHECK_RUN_ID"])
    request = Request(
        f"{os.environ['GITHUB_API_URL']}/repos/{os.environ['GITHUB_REPOSITORY']}/actions/jobs/{job_id}",
        headers={"Authorization": f"Bearer {os.environ['GH_TOKEN']}"},
    )
    with urlopen(request, timeout=4) as response:
        job = json.load(response)
    if (
        job["id"] != job_id
        or job["run_id"] != int(os.environ["GITHUB_RUN_ID"])
        or job["run_attempt"] != int(os.environ["GITHUB_RUN_ATTEMPT"])
    ):
        raise ValueError("GitHub returned a different job or attempt")
    output("started_at", datetime.fromisoformat(job["started_at"]).isoformat())


def stage_capture_archive(paths, archive):
    """Read every expected screenshot and verify the completed ZIP before publishing its path."""
    workspace = Path.cwd()
    names = set()
    with ZipFile(archive, "x") as bundle:
        for source in map(Path, paths):
            if (
                source.is_symlink()
                or not source.resolve().is_relative_to(workspace)
                or source.suffix != ".png"
                or not source.is_file()
                or not source.stat().st_size
                or source.name in names
            ):
                raise ValueError(f"Invalid required browser capture: {source}")
            bundle.write(source, source.name)
            names.add(source.name)
    with ZipFile(archive) as bundle:
        if bundle.testzip() is not None:
            raise ValueError("Browser capture ZIP failed its integrity check")


def stage(manifest, required=False):
    paths = Path(manifest).read_text(encoding="utf-8").splitlines()
    if required and not paths:
        raise ValueError("Expected at least one browser capture")
    if paths:
        archive = Path(os.environ["RUNNER_TEMP"]) / f"{os.environ['CAPTURE_NAME']}.zip"
        stage_capture_archive(paths, archive)
        output("archive", archive)
        print(f"Verified and staged {len(paths)} browser captures.")


def delivery_kind(test, verifier, archive, status):
    if test in ("failure", "cancelled") or verifier in ("failure", "cancelled"):
        return "diagnostics"
    if test == verifier == status == "success" and archive:
        return "captures"
    return None


def upload_minutes(started_at, job_minutes, now):
    # Sibling uploads took seconds. Allow one minute for delivery plus 30 seconds
    # for runner teardown after a step timeout, reporting and scheduling.
    if not started_at:
        return 0
    elapsed = (now - datetime.fromisoformat(started_at)).total_seconds()
    delivery_minutes = 1
    latest_start = 60 * (job_minutes - delivery_minutes) - 30
    return delivery_minutes if 0 <= elapsed <= latest_start else 0


def delivery_budget():
    started_at = os.environ["JOB_STARTED_AT"]
    minutes = upload_minutes(
        started_at, int(os.environ["JOB_MINUTES"]), datetime.now(timezone.utc)
    )
    reason = (
        "the remaining job time is too short"
        if started_at
        else "the job start time is unavailable"
    )
    return minutes, reason


def report(reason):
    message = (
        f"{reason} Test outcome: {os.environ['TEST_OUTCOME'] or 'unavailable'}. "
        f"Capture verification: {os.environ['VERIFY_OUTCOME'] or 'not run'}."
    )
    print(f"::warning title=Browser evidence delivery failed::{message}")
    with open(os.environ["GITHUB_STEP_SUMMARY"], "a", encoding="utf-8") as stream:
        print(f"### Browser evidence delivery failed\n\n{message}", file=stream)


def plan():
    archive = os.environ["CAPTURE_ARCHIVE"]
    kind = delivery_kind(
        os.environ["TEST_OUTCOME"],
        os.environ["VERIFY_OUTCOME"],
        archive,
        os.environ["JOB_STATUS"],
    )
    if kind is None:
        return
    minutes, reason = delivery_budget()
    if not minutes:
        report(f"{kind.capitalize()} upload was not attempted because {reason}.")
        return
    diagnostics = kind == "diagnostics"
    path = os.environ["DIAGNOSTIC_PATHS"].strip() if diagnostics else archive
    name = os.environ["DIAGNOSTIC_NAME"] if diagnostics else Path(archive).name
    output("timeout_minutes", minutes)
    output("archive", str(diagnostics).lower())
    output("name", name)
    with open(os.environ["GITHUB_OUTPUT"], "a", encoding="utf-8") as stream:
        print(
            f"path<<BROWSER_EVIDENCE_PATHS\n{path}\nBROWSER_EVIDENCE_PATHS", file=stream
        )


def plan_nightly():
    outcome = os.environ["JOB_STATUS"]
    output("workload_outcome", outcome)
    minutes, reason = delivery_budget()
    if minutes:
        output("timeout_minutes", minutes)
    elif outcome == "success":
        raise SystemExit(
            f"Required nightly proof upload cannot start because {reason}."
        )
    else:
        print(
            f"::warning::Nightly diagnostics upload was not attempted because {reason}."
        )


if __name__ == "__main__":
    match sys.argv[1:]:
        case ["clock"]:
            record_start()
        case ["stage", manifest]:
            stage(manifest)
        case ["stage", manifest, "--require"]:
            stage(manifest, required=True)
        case ["plan"]:
            plan()
        case ["nightly"]:
            plan_nightly()
        case ["report"]:
            report(
                f"{os.environ['EVIDENCE_NAME']} upload ended with outcome "
                f"{os.environ['UPLOAD_OUTCOME']}."
            )
        case _:
            raise SystemExit(
                "Expected clock, stage <manifest>, plan, nightly, or report"
            )
