"""Re-run only a PR gate blocked on its reviewer comment or status."""

import importlib.util
import json
import os
from pathlib import Path
import subprocess
import sys


POLICY_PATH = Path(__file__).resolve().parent / "critical-paths.json"
VERIFIER = POLICY_PATH.with_name("critical-review.py")
spec = importlib.util.spec_from_file_location("critical_review", VERIFIER)
review = importlib.util.module_from_spec(spec)
spec.loader.exec_module(review)
REVIEW_STEP = "Require the critical-path review verdict"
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
    match = review.GO_COMMENT.fullmatch(comment.get("body") or "")
    if not match:
        raise Skip(
            f"comment {comment['id']} must contain a single 'VERDICT: GO <sha>' "
            "line followed only by 'Findings: none'"
        )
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
    matching = [
        run
        for run in runs
        if any(pr["number"] == number for pr in run["pull_requests"])
    ]
    if not matching:
        raise Skip(f"CI history does not belong to PR #{number}")
    run = max(matching, key=lambda row: row["run_number"])
    if len(run["pull_requests"]) != 1:
        raise Skip(f"run {run['id']} has ambiguous PR membership")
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
    failures = [
        (step["name"], step["conclusion"])
        for step in gate["steps"]
        if step["conclusion"] in FAILED
    ]
    if failures != [(REVIEW_STEP, "failure")]:
        raise Skip("ci-gate did not fail solely on the review step")
    return gate


def rerun(event, repository, reviewers):
    repo = f"repos/{repository}"
    signed = review.signed_reviews()
    if signed:
        if os.environ.get("GITHUB_EVENT_NAME") != "status":
            raise Skip("waiting for review-verdict status")
        try:
            number, sha, base, _ = review.receipt_scope(
                event, repository, event.get("sender")
            )
        except ValueError as reason:
            raise Skip(str(reason)) from None
        if event.get("sha") != sha:
            raise Skip("review-verdict event names another head")
    else:
        if os.environ.get("GITHUB_EVENT_NAME") == "status":
            raise Skip("signed reviews are disabled")
        number, sha = verdict_head(event, reviewers)
    pr = github(f"{repo}/pulls/{number}")
    require_current_head(pr, number, sha, repository)
    if signed and pr["base"]["sha"] != base:
        raise Skip("review-verdict event names another base")
    query = f"event=pull_request&head_sha={sha}&per_page=100"
    pages = github(
        "--paginate", "--slurp", f"{repo}/actions/workflows/ci.yml/runs?{query}"
    )
    runs = [run for page in pages for run in page["workflow_runs"]]
    if any(page["total_count"] != len(runs) for page in pages):
        raise Skip("incomplete CI run history")
    run = latest_run(runs, number, sha)
    jobs = f"{repo}/actions/runs/{run['id']}/jobs?filter=latest&per_page=100"
    pages = github("--paginate", "--slurp", jobs)
    gate = failed_gate(run, [job for page in pages for job in page["jobs"]])
    if signed:
        ids, patterns = review.load_policy(repo, base)
        receipt = review.check_pr(repo, number, sha, pr["base"]["ref"], ids, patterns)
        if not receipt or any(
            receipt[field] != event[field]
            for field in ("id", "description", "target_url")
        ):
            raise Skip("no matching current critical review-verdict")
    else:
        # Run and job discovery can outlive a GO. Check the live head and
        # the newest trusted decision again immediately before the write.
        require_current_head(github(f"{repo}/pulls/{number}"), number, sha, repository)
        reviewed, comment_id = review.reviewed_commit(repo, number, reviewers)
        trigger = event["comment"]["id"]
        if (
            type(trigger) is not int
            or trigger < 1
            or type(comment_id) is not int
            or (reviewed, comment_id) != (sha, trigger)
        ):
            raise Skip("the triggering comment is no longer the current GO")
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
