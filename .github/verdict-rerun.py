"""Refresh a failed Tier 1 gate when the reviewer App publishes admission."""

import importlib.util
import json
import os
from pathlib import Path
import subprocess
import sys
from datetime import datetime
from typing import NamedTuple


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
VERDICT_STEP = "Require the critical-path review verdict"


class Trigger(NamedTuple):
    number: int
    candidate: str | None = None
    status_id: int | None = None
    run: tuple | None = None


class Skip(Exception):
    """The App status does not call for refreshing a failed ci-gate."""


def authorize(event, repository, server, account_id):
    if (event.get("repository") or {}).get("full_name") != repository:
        raise Skip("event belongs to a different repository")
    if "workflow_run" in event:
        run = event["workflow_run"]
        if (
            event.get("action") != "completed"
            or run["status"] != "completed"
            or run["conclusion"] != "failure"
            or run["path"] != CI_WORKFLOW
            or run["event"] != "pull_request"
            or (run.get("head_repository") or {}).get("full_name") != repository
            or (run.get("repository") or {}).get("full_name") != repository
            or len(run["pull_requests"]) != 1
        ):
            raise Skip("completion does not identify a failed same-repository CI run")
        return Trigger(
            run["pull_requests"][0]["number"], run=(run["id"], run["run_attempt"])
        )

    sender = event.get("sender") or {}
    if sender.get("id") != account_id or sender.get("type") != "Bot":
        raise Skip("event sender is not the reviewer App")
    if (
        event.get("context") != review.VERDICT_CONTEXT
        or event.get("state") != "success"
    ):
        raise Skip("status event does not grant admission")
    candidate = review.commit_sha(event["sha"])
    status_id = event["id"]
    if type(status_id) is not int or status_id <= 0:
        raise ValueError("status event has no decision ID")
    return Trigger(review.status_pr(event, repository, server), candidate, status_id)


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


def failed_gate(repo, run, scope, status):
    if run["status"] != "completed":
        raise Skip(
            f"run {run['id']} is active; its completion will reconcile the decision"
        )

    endpoint = f"{repo}/actions/runs/{run['id']}/jobs?filter=latest&per_page=100"
    pages = review.github("--paginate", "--slurp", endpoint)
    jobs = [job for page in pages for job in page["jobs"]]
    gates = [job for job in jobs if job["name"] == GATE_JOB]
    if len(gates) != 1:
        raise Skip(f"run {run['id']} has {len(gates)} {GATE_JOB} jobs")
    gate = gates[0]
    if gate["conclusion"] != "failure":
        raise Skip(f"{GATE_JOB} concluded {gate['conclusion']}")
    if (
        any(
            job["run_id"] != run["id"]
            or job["head_sha"] != scope.head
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
    failures = [step for step in gate["steps"] if step["conclusion"] == "failure"]
    if len(failures) != 1 or failures[0]["name"] != VERDICT_STEP:
        raise Skip(f"run {run['id']} did not fail only on its review decision")
    published = datetime.fromisoformat(status["created_at"])
    started = datetime.fromisoformat(failures[0]["started_at"])
    if published < started or (published == started and run["run_attempt"] > 1):
        raise Skip(
            f"run {run['id']} had the current decision when the verdict step started"
        )
    return gate


def attempt(run):
    return run["id"], run["run_attempt"]


def rerun(event, repository, server, account_id):
    trigger = authorize(event, repository, server, account_id)
    repo = f"repos/{repository}"
    scope = review.current_scope(repo, trigger.number)
    if trigger.candidate is not None and trigger.candidate != scope.candidate:
        raise Skip(f"PR #{scope.number} has a different test merge candidate")

    def current_success():
        status = review.latest_review_status(repo, scope, account_id)
        if trigger.status_id is not None and status["id"] != trigger.status_id:
            raise Skip(f"PR #{scope.number} already has a newer reviewer App decision")
        review.status_decision(status, scope, repository, server)
        if status["state"] != "success":
            raise Skip(f"PR #{scope.number} lacks a successful reviewer App decision")
        return status

    status = current_success()
    target = scope.head, scope.branch, scope.target
    run = latest_run(repo, scope.number, target, repository)
    if trigger.run is not None and trigger.run != attempt(run):
        raise Skip(f"PR #{scope.number} completion is for a different CI attempt")
    gate = failed_gate(repo, run, scope, status)
    if (
        review.current_scope(repo, scope.number) != scope
        or attempt(latest_run(repo, scope.number, target, repository)) != attempt(run)
        or current_success()["id"] != status["id"]
    ):
        raise Skip(f"PR #{scope.number} or its CI attempt changed during reevaluation")
    try:
        review.github(
            "--method", "POST", f"{repo}/actions/jobs/{gate['id']}/rerun", parse=False
        )
    except subprocess.CalledProcessError:
        if attempt(latest_run(repo, scope.number, target, repository)) == attempt(run):
            raise
        raise Skip(f"PR #{scope.number} already has a newer CI attempt") from None
    return f"Requested {GATE_JOB} reevaluation for job {gate['id']} of run {run['id']} for PR #{scope.number} at {scope.head}"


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
            trigger = authorize(event, repository, server, account_id)
            with Path(os.environ["GITHUB_OUTPUT"]).open(
                "a", encoding="utf-8"
            ) as output:
                print(f"number={trigger.number}", file=output)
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
