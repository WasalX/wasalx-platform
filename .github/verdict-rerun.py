"""Re-run a PR's ci-gate when a configured reviewer's verdict comment changes.

A valid GO on the current head re-runs a failed gate. A NO_GO, an invalid
verdict, or an edit or deletion of a verdict re-runs a passing gate, so the
required check reflects the newest verdict.
"""

import importlib.util
import json
import os
from pathlib import Path
import subprocess
import sys


POLICY_PATH = Path(__file__).resolve().parent / "critical-paths.json"
# The ci-gate verifier owns the verdict rules this workflow shares.
_spec = importlib.util.spec_from_file_location(
    "critical_review", POLICY_PATH.with_name("critical-review.py")
)
review = importlib.util.module_from_spec(_spec)
_spec.loader.exec_module(review)
CI_WORKFLOW = ".github/workflows/ci.yml"
GATE_JOB = "ci-gate"
ACTIONS = frozenset({"created", "edited", "deleted"})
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


def parsed(body, comment_id):
    """Return the ci-gate verifier's reading of a body, with ValueError as text."""
    try:
        return review.parse_verdict(body, comment_id)
    except ValueError as reason:
        return str(reason)


def verdict_change(event, reviewers):
    """Return the PR number and either the GO head SHA or why admission may end."""
    issue, comment = event["issue"], event["comment"]
    action, comment_id = event.get("action"), comment["id"]
    if action not in ACTIONS:
        raise Skip(f"comment {comment_id} was {action}")
    if not issue.get("pull_request"):
        raise Skip(f"#{issue['number']} is not a pull request")
    author = (comment.get("user") or {}).get("id")
    if author not in reviewers:
        raise Skip(f"comment {comment_id} author {author} is not a reviewer")
    verdict = parsed(comment.get("body"), comment_id)
    if verdict is None:
        previous = ((event.get("changes") or {}).get("body") or {}).get("from")
        if action == "edited" and parsed(previous, comment_id) is not None:
            reason = f"verdict comment {comment_id} no longer carries a verdict"
            return issue["number"], None, reason
        raise Skip(f"comment {comment_id} carries no verdict")
    if action == "deleted":
        return issue["number"], None, f"verdict comment {comment_id} was deleted"
    if isinstance(verdict, str):
        return issue["number"], None, verdict
    if verdict[0] != "GO":
        return issue["number"], None, f"NO_GO verdict on {verdict[1]}"
    return issue["number"], verdict[1], None


def require_current_head(pr, number, sha, repository):
    if pr["number"] != number or pr["state"] != "open":
        raise Skip(f"PR #{number} is not open")
    head = pr["head"]
    if (head.get("repo") or {}).get("full_name") != repository:
        raise Skip(f"PR #{number} comes from a fork")
    if sha is not None and head["sha"] != sha:
        raise Skip(f"GO names {sha} but PR #{number} head is {head['sha']}")
    return head["sha"]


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


def gate_job(run, jobs):
    gates = [job for job in jobs if job["name"] == GATE_JOB]
    if len(gates) != 1:
        raise Skip(f"run {run['id']} has {len(gates)} {GATE_JOB} jobs")
    return gates[0]


def passing_gate(run, jobs, reason):
    gate = gate_job(run, jobs)
    if gate["conclusion"] != "success":
        raise Skip(
            f"run {run['id']} {GATE_JOB} concluded {gate['conclusion']}; "
            f"no admission to withdraw ({reason})"
        )
    return gate


def failed_gate(run, jobs):
    gate = gate_job(run, jobs)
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
    number, sha, reason = verdict_change(event, reviewers)
    pr = github(f"{repo}/pulls/{number}")
    head = require_current_head(pr, number, sha, repository)
    query = f"event=pull_request&head_sha={head}&per_page=100"
    runs = github(f"{repo}/actions/workflows/ci.yml/runs?{query}")["workflow_runs"]
    run = latest_run(runs, number, head)
    jobs = f"{repo}/actions/runs/{run['id']}/jobs?filter=latest&per_page=100"
    pages = github("--paginate", "--slurp", jobs)
    jobs = [job for page in pages for job in page["jobs"]]
    gate = failed_gate(run, jobs) if reason is None else passing_gate(run, jobs, reason)
    github("--method", "POST", f"{repo}/actions/jobs/{gate['id']}/rerun", parse=False)
    result = f"re-ran job {gate['id']} of run {run['id']} for PR #{number} at {head}"
    return result if reason is None else f"withdrew admission: {result} ({reason})"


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
