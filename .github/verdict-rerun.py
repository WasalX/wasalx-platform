"""Re-run a PR's failed ci-gate when a configured reviewer posts a GO on its head."""

import importlib.util
import json
import os
from pathlib import Path
import re
import subprocess
import sys


POLICY_PATH = Path(__file__).resolve().parent / "critical-paths.json"
# The ci-gate verifier owns the verdict rules this workflow shares.
_spec = importlib.util.spec_from_file_location(
    "critical_review", POLICY_PATH.with_name("critical-review.py")
)
review = importlib.util.module_from_spec(_spec)
_spec.loader.exec_module(review)
GO = re.compile(r"VERDICT: GO ([0-9a-f]{40})")
CI_WORKFLOW = ".github/workflows/ci.yml"
GATE_JOB = "ci-gate"
FAILED = frozenset(
    {"failure", "cancelled", "timed_out", "action_required", "startup_failure"}
)


class Skip(Exception):
    """The comment does not call for a ci-gate re-run."""


def github(*args, parse=True):
    result = subprocess.run(
        ["gh", "api", *args], check=True, stdout=subprocess.PIPE, timeout=20
    )
    return json.loads(result.stdout) if parse else None


def reviewer_ids(path=POLICY_PATH):
    ids = json.loads(Path(path).read_text(encoding="utf-8"))["reviewerAccountIds"]
    if (
        not isinstance(ids, list)
        or not ids
        or any(type(account_id) is not int or account_id <= 0 for account_id in ids)
    ):
        raise ValueError("Invalid reviewerAccountIds in critical-path configuration")
    return set(ids)


def verdict_head(event, reviewers):
    """Return the PR number and head SHA a reviewer's GO comment names."""
    issue, comment = event["issue"], event["comment"]
    if event.get("action") != "created":
        raise Skip(f"comment {comment['id']} was not newly created")
    if not issue.get("pull_request"):
        raise Skip(f"#{issue['number']} is not a pull request")
    author = (comment.get("user") or {}).get("id")
    if author not in reviewers:
        raise Skip(f"comment {comment['id']} author {author} is not a reviewer")
    lines = (comment.get("body") or "").splitlines()
    match = GO.fullmatch(lines[0]) if lines else None
    verdicts = [line for line in lines if line.lstrip().startswith("VERDICT:")]
    # ci-gate rejects a comment with more than one verdict line.
    if not match or len(verdicts) != 1:
        raise Skip(
            f"comment {comment['id']} is not a single 'VERDICT: GO <sha>' first line"
        )
    try:
        review.require_findings_none(comment.get("body"), comment["id"])
    except ValueError as reason:
        raise Skip(str(reason)) from None
    return issue["number"], match[1]


def require_current_head(pr, number, sha, repository):
    if pr["number"] != number or pr["state"] != "open":
        raise Skip(f"PR #{number} is not open")
    head = pr["head"]
    if (head.get("repo") or {}).get("full_name") != repository:
        raise Skip(f"PR #{number} comes from a fork")
    if head["sha"] != sha:
        raise Skip(f"GO names {sha} but PR #{number} head is {head['sha']}")


def latest_run(runs, number, sha):
    runs = [
        run
        for run in runs
        if run["path"] == CI_WORKFLOW
        and run["event"] == "pull_request"
        and run["head_sha"] == sha
    ]
    if not runs:
        raise Skip(f"no ci pull_request run exists for {sha}")
    run = max(runs, key=lambda row: row["run_number"])
    if not any(pr["number"] == number for pr in run["pull_requests"]):
        raise Skip(f"run {run['id']} does not belong to PR #{number}")
    if run["status"] != "completed":
        raise Skip(f"run {run['id']} is {run['status']}; ci-gate reads the verdict")
    return run


def failed_gate(run, jobs):
    gates = [job for job in jobs if job["name"] == GATE_JOB]
    if len(gates) != 1:
        raise Skip(f"run {run['id']} has {len(gates)} {GATE_JOB} jobs")
    gate = gates[0]
    if gate["conclusion"] != "failure":
        raise Skip(f"run {run['id']} {GATE_JOB} concluded {gate['conclusion']}")
    others = sorted(
        job["name"] for job in jobs if job is not gate and job["conclusion"] in FAILED
    )
    if others:
        raise Skip(f"run {run['id']} has other failed jobs: {', '.join(others)}")
    return gate


def rerun(event, repository, reviewers):
    repo = f"repos/{repository}"
    number, sha = verdict_head(event, reviewers)
    require_current_head(github(f"{repo}/pulls/{number}"), number, sha, repository)
    query = f"event=pull_request&head_sha={sha}&per_page=100"
    runs = github(f"{repo}/actions/workflows/ci.yml/runs?{query}")["workflow_runs"]
    run = latest_run(runs, number, sha)
    jobs = f"{repo}/actions/runs/{run['id']}/jobs?filter=latest&per_page=100"
    pages = github("--paginate", "--slurp", jobs)
    gate = failed_gate(run, [job for page in pages for job in page["jobs"]])
    github("--method", "POST", f"{repo}/actions/jobs/{gate['id']}/rerun", parse=False)
    return f"re-ran job {gate['id']} of run {run['id']} for PR #{number} at {sha}"


def main():
    try:
        event = json.loads(Path(os.environ["GITHUB_EVENT_PATH"]).read_bytes())
        result = rerun(event, os.environ["GITHUB_REPOSITORY"], reviewer_ids())
    except Skip as reason:
        print(f"No {GATE_JOB} re-run: {reason}")
        return
    except (
        KeyError,
        TypeError,
        ValueError,
        OSError,
        subprocess.SubprocessError,
    ) as exc:
        sys.exit(f"Verdict re-run failed: {exc}")
    print(f"Verdict GO: {result}")


if __name__ == "__main__":
    main()
