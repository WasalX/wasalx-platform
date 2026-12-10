"""Refresh a failed Tier 1 gate when the reviewer App publishes admission."""

import importlib.util
import json
import os
from pathlib import Path
import re
import subprocess
import sys
import time


_spec = importlib.util.spec_from_file_location(
    "critical_review", Path(__file__).resolve().with_name("critical-review.py")
)
review = importlib.util.module_from_spec(_spec)
_spec.loader.exec_module(review)
CI_WORKFLOW = ".github/workflows/ci.yml"
GATE_JOB = "ci-gate"
FAILED = frozenset(
    {"failure", "cancelled", "timed_out", "action_required", "startup_failure", "stale"}
)
NOT_STARTED = frozenset({"queued", "pending", "requested", "waiting"})
POLL_SECONDS = 5
WAIT_SECONDS = 60


class Skip(Exception):
    """The App status does not call for refreshing a failed ci-gate."""


def authorize(event, repository, server, account_id):
    sender = event.get("sender") or {}
    if sender.get("id") != account_id or sender.get("type") != "Bot":
        raise Skip("event sender is not the reviewer App")
    if (event.get("repository") or {}).get("full_name") != repository:
        raise Skip("status event belongs to a different repository")
    if (
        event.get("context") != review.VERDICT_CONTEXT
        or event.get("state") != "success"
    ):
        raise Skip("status event does not grant admission")
    sha = review.commit_sha(event["sha"])
    status_id = event["id"]
    if type(status_id) is not int or status_id <= 0:
        raise ValueError("status event has no decision ID")
    prefix = review.pr_url(server, repository, "")
    target = re.fullmatch(
        re.escape(prefix) + r"([1-9][0-9]*)(?:#issuecomment-[1-9][0-9]*)?",
        event["target_url"],
    )
    if target is None:
        raise Skip("status has no PR in this repository")
    number = int(target[1])
    review.status_decision(
        event, number, sha, review.pr_url(server, repository, number)
    )
    return number, sha, status_id


def latest_run(repo, number, target, repository):
    sha, head_ref, base_ref = target
    query = f"event=pull_request&head_sha={sha}&per_page=100"
    pages = review.github(
        "--paginate", "--slurp", f"{repo}/actions/workflows/ci.yml/runs?{query}"
    )
    runs = [
        run
        for page in pages
        for run in page["workflow_runs"]
        if run["path"] == CI_WORKFLOW
        and run["event"] == "pull_request"
        and run["head_sha"] == sha
        and run["head_branch"] == head_ref
        and (run.get("repository") or {}).get("full_name") == repository
        and (run.get("head_repository") or {}).get("full_name") == repository
        and [
            (pr["number"], pr["base"]["ref"], pr["head"]["ref"], pr["head"]["sha"])
            for pr in run["pull_requests"]
        ]
        == [(number, base_ref, head_ref, sha)]
    ]
    if not runs:
        raise Skip(f"no unambiguous ci pull_request run for PR #{number} at {sha}")
    newest = max(run["run_number"] for run in runs)
    selected = [run for run in runs if run["run_number"] == newest]
    if len(selected) != 1:
        raise Skip(f"PR #{number} has ambiguous ci runs at {sha}")
    return selected[0]


def await_failed_gate(repo, number, target, repository):
    deadline = time.monotonic() + WAIT_SECONDS
    while True:
        run = latest_run(repo, number, target, repository)
        endpoint = f"{repo}/actions/runs/{run['id']}/jobs?filter=latest&per_page=100"
        pages = review.github("--paginate", "--slurp", endpoint)
        jobs = [job for page in pages for job in page["jobs"]]
        gates = [job for job in jobs if job["name"] == GATE_JOB]
        if run["status"] != "completed" and (
            not gates or (len(gates) == 1 and gates[0]["status"] in NOT_STARTED)
        ):
            raise Skip(f"run {run['id']} will read the decision when {GATE_JOB} starts")
        if len(gates) != 1:
            raise Skip(f"run {run['id']} has {len(gates)} {GATE_JOB} jobs")
        gate = gates[0]
        if run["status"] == "completed":
            break
        if time.monotonic() >= deadline:
            raise Skip(f"run {run['id']} is still active")
        time.sleep(POLL_SECONDS)

    if gate["conclusion"] != "failure":
        raise Skip(f"{GATE_JOB} concluded {gate['conclusion']}")
    if (
        any(
            job["run_id"] != run["id"]
            or job["head_sha"] != target[0]
            or job["status"] != "completed"
            for job in jobs
        )
        or gate["run_attempt"] != run["run_attempt"]
    ):
        raise Skip(
            f"run {run['id']} does not match its completed {GATE_JOB} job snapshot"
        )
    others = sorted(
        job["name"] for job in jobs if job is not gate and job["conclusion"] in FAILED
    )
    if others:
        raise Skip(f"run {run['id']} has other failed jobs: {', '.join(others)}")
    return run, gate


def rerun(event, repository, server, account_id):
    number, sha, status_id = authorize(event, repository, server, account_id)
    repo = f"repos/{repository}"
    pull = f"{repo}/pulls/{number}"
    url = review.pr_url(server, repository, number)

    def current():
        return review.pr_target(review.github(pull), number, repository)

    def require_current_decision():
        status = review.latest_review_status(repo, number, sha, account_id)
        if status["id"] != status_id:
            raise Skip(f"PR #{number} already has a newer reviewer App decision")
        review.status_decision(status, number, sha, url)
        if status["state"] != "success":
            raise Skip(f"PR #{number} does not have a successful reviewer App decision")

    target = current()
    if target[0] != sha:
        raise Skip(f"PR #{number} moved from {sha}")
    require_current_decision()
    run, gate = await_failed_gate(repo, number, target, repository)
    newest = latest_run(repo, number, target, repository)
    if current() != target or (newest["id"], newest["run_attempt"]) != (
        run["id"],
        run["run_attempt"],
    ):
        raise Skip(f"PR #{number} or its CI attempt changed during reevaluation")
    require_current_decision()
    try:
        review.github(
            "--method", "POST", f"{repo}/actions/jobs/{gate['id']}/rerun", parse=False
        )
    except subprocess.CalledProcessError:
        newer = latest_run(repo, number, target, repository)
        if newer["id"] == run["id"] and newer["run_attempt"] == run["run_attempt"]:
            raise
        raise Skip(f"PR #{number} already has a newer CI attempt") from None
    return f"Requested {GATE_JOB} reevaluation for job {gate['id']} of run {run['id']} for PR #{number} at {sha}"


def main(mode="rerun"):
    try:
        event = json.loads(Path(os.environ["GITHUB_EVENT_PATH"]).read_bytes())
        repository, server = (
            os.environ["GITHUB_REPOSITORY"],
            os.environ["GITHUB_SERVER_URL"],
        )
        account_id = review.app_account_id(
            os.environ.get(review.VERDICT_ACCOUNT_VAR, "")
        )
        if mode == "authorize":
            number, _, _ = authorize(event, repository, server, account_id)
            with Path(os.environ["GITHUB_OUTPUT"]).open(
                "a", encoding="utf-8"
            ) as output:
                print(f"number={number}", file=output)
            return
        print(rerun(event, repository, server, account_id))
    except Skip as reason:
        print(f"No {GATE_JOB} reevaluation: {reason}")
    except (
        KeyError,
        TypeError,
        ValueError,
        OSError,
        subprocess.SubprocessError,
    ) as exc:
        sys.exit(f"Verdict reevaluation failed: {exc}")


if __name__ == "__main__":
    main(*sys.argv[1:])
