"""Reevaluate a PR's gate when an authorized reviewer changes its verdict."""

import importlib.util
import json
import os
from pathlib import Path
import subprocess
import sys
import time


POLICY_PATH = Path(__file__).resolve().parent / "critical-paths.json"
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
NOT_STARTED = frozenset({"queued", "pending", "requested", "waiting"})
POLL_SECONDS = 5
WAIT_SECONDS = 60
CANCEL_WAIT_SECONDS = 20


class Skip(Exception):
    """The comment does not call for a ci-gate reevaluation."""


def github(*args, parse=True):
    result = subprocess.run(
        ["gh", "api", *args], check=True, stdout=subprocess.PIPE, timeout=20
    )
    return json.loads(result.stdout) if parse else None


def reviewer_ids(path=POLICY_PATH):
    return review.reviewer_account_ids(json.loads(Path(path).read_text(encoding="utf-8")))


def carries_verdict(body, comment_id):
    try:
        return review.parse_verdict(body, comment_id) is not None
    except ValueError:
        # A malformed candidate must also supersede an earlier GO.
        return True


def authorize(event, reviewers):
    issue, comment = event["issue"], event["comment"]
    action, comment_id = event.get("action"), comment["id"]
    if action not in ACTIONS:
        raise Skip(f"comment {comment_id} was {action}")
    if not issue.get("pull_request"):
        raise Skip(f"#{issue['number']} is not a pull request")
    author = (comment.get("user") or {}).get("id")
    if type(author) is not int or author not in reviewers:
        raise Skip(f"comment {comment_id} author {author} is not a reviewer")
    previous = ((event.get("changes") or {}).get("body") or {}).get("from")
    if not (
        carries_verdict(comment.get("body"), comment_id)
        or (action == "edited" and carries_verdict(previous, comment_id))
    ):
        raise Skip(f"comment {comment_id} carries no verdict")
    return "reevaluate" if action == "created" else "withdraw"


def current_target(pr, number, repository):
    if pr["number"] != number or pr["state"] != "open":
        raise Skip(f"PR #{number} is not open")
    head = pr["head"]
    if (head.get("repo") or {}).get("full_name") != repository:
        raise Skip(f"PR #{number} comes from a fork")
    return review.commit_sha(head["sha"]), head["ref"], pr["base"]["ref"]


def record_withdrawal(event, repository, reviewers):
    if authorize(event, reviewers) != "withdraw":
        raise Skip("a new comment does not need a withdrawal record")
    number, comment_id = event["issue"]["number"], event["comment"]["id"]
    repo = f"repos/{repository}"
    # A closed PR can reopen on the same head, so it still needs the record.
    if github(f"{repo}/pulls/{number}")["number"] != number:
        raise ValueError(f"Could not identify PR #{number} for withdrawal")
    if any(
        review.withdrawn_comment_id(comment) >= comment_id
        for comment in review.issue_comments(repo, number)
    ):
        return f"Withdrawal of comment {comment_id} is already recorded on PR #{number}"
    github(
        "--method", "POST", f"{repo}/issues/{number}/comments",
        "-f", f"body={review.WITHDRAWAL_PREFIX}{comment_id}", parse=False,
    )
    return f"Recorded withdrawal of comment {comment_id} on PR #{number}"


def latest_run(repo, number, target):
    sha, head_ref, base_ref = target
    query = f"event=pull_request&head_sha={sha}&per_page=100"
    pages = github("--paginate", "--slurp", f"{repo}/actions/workflows/ci.yml/runs?{query}")
    runs = [
        run
        for page in pages
        for run in page["workflow_runs"]
        if run["path"] == CI_WORKFLOW
        and run["event"] == "pull_request"
        and run["head_sha"] == sha
        and run["head_branch"] == head_ref
        and [(pr["number"], pr["base"]["ref"]) for pr in run["pull_requests"]]
        == [(number, base_ref)]
    ]
    if not runs:
        raise Skip(f"no ci pull_request run for PR #{number} exists at {sha}")
    return max(runs, key=lambda row: row["run_number"])


def await_gate(repo, number, target, current):
    """Wait only when the gate could already have read a superseded verdict."""
    deadline = time.monotonic() + WAIT_SECONDS
    cancelled_run = None
    while True:
        run = latest_run(repo, number, target)
        endpoint = f"{repo}/actions/runs/{run['id']}"
        pages = github("--paginate", "--slurp", f"{endpoint}/jobs?filter=latest&per_page=100")
        jobs = [job for page in pages for job in page["jobs"]]
        gates = [job for job in jobs if job["name"] == GATE_JOB]
        if run["status"] == "completed":
            if len(gates) != 1:
                raise Skip(f"run {run['id']} has {len(gates)} {GATE_JOB} jobs")
            return run, jobs, gates[0], cancelled_run == run["id"]
        if all(gate["status"] in NOT_STARTED for gate in gates):
            raise Skip(f"run {run['id']} will read the verdict when {GATE_JOB} starts")
        if time.monotonic() >= deadline:
            if cancelled_run is not None:
                raise TimeoutError(f"CI run {run['id']} did not finish after cancellation")
            if current() != target:
                raise Skip(f"PR #{number} changed during CI; its new run reads the verdict")
            try:
                github("--method", "POST", f"{endpoint}/cancel", parse=False)
            except subprocess.CalledProcessError:
                # The run may have completed between the read and the cancel request.
                if github(endpoint)["status"] != "completed":
                    raise
            cancelled_run = run["id"]
            deadline = time.monotonic() + CANCEL_WAIT_SECONDS
        time.sleep(POLL_SECONDS)


def admission_reason(repo, number, head, reviewers):
    try:
        sha = review.reviewed_commit(repo, number, reviewers)
    except ValueError as reason:
        return str(reason)
    if sha != head:
        return f"GO on {sha} does not name the current head {head}"
    return None


def rerun(event, repository, reviewers):
    authorize(event, reviewers)
    repo = f"repos/{repository}"
    number = event["issue"]["number"]
    pull = f"{repo}/pulls/{number}"

    def current():
        return current_target(github(pull), number, repository)

    target = current()
    head = target[0]
    run, jobs, gate, cancelled = await_gate(repo, number, target, current)
    reason = admission_reason(repo, number, head, reviewers)
    conclusion = gate["conclusion"]
    if reason is None:
        if conclusion not in {"failure", "cancelled"}:
            raise Skip(f"{GATE_JOB} concluded {conclusion}")
        others = sorted(
            job["name"] for job in jobs if job is not gate and job["conclusion"] in FAILED
        )
        if others:
            raise Skip(f"run {run['id']} has other failed jobs: {', '.join(others)}")
    elif conclusion != "success" and not (cancelled and conclusion == "cancelled"):
        raise Skip(f"{GATE_JOB} concluded {conclusion}; no admission to withdraw ({reason})")

    if current() != target:
        raise Skip(f"PR #{number} changed during CI; its new run reads the verdict")
    try:
        github("--method", "POST", f"{repo}/actions/jobs/{gate['id']}/rerun", parse=False)
    except subprocess.CalledProcessError:
        newer = latest_run(repo, number, target)
        if newer["id"] == run["id"] and newer["run_attempt"] == run["run_attempt"]:
            raise
        raise Skip(f"PR #{number} already has a newer CI attempt that reads the verdict") from None
    result = (
        f"Requested {GATE_JOB} reevaluation for job {gate['id']} of run {run['id']} "
        f"for PR #{number} at {head}"
    )
    return result if reason is None else f"{result} ({reason})"


def main(mode="rerun"):
    try:
        event = json.loads(Path(os.environ["GITHUB_EVENT_PATH"]).read_bytes())
        reviewers = reviewer_ids()
        if mode == "authorize":
            route = authorize(event, reviewers)
            with Path(os.environ["GITHUB_OUTPUT"]).open("a", encoding="utf-8") as output:
                print(f"route={route}", file=output)
            return
        operation = {"record": record_withdrawal, "rerun": rerun}[mode]
        result = operation(event, os.environ["GITHUB_REPOSITORY"], reviewers)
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
    print(result)


if __name__ == "__main__":
    main(*sys.argv[1:])
