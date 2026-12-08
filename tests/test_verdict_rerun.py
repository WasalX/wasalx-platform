import importlib.util
import io
import json
import os
from pathlib import Path
import subprocess
import tempfile
import unittest
from contextlib import redirect_stdout
from unittest.mock import patch


SCRIPT = Path(__file__).resolve().parents[1] / ".github/verdict-rerun.py"
spec = importlib.util.spec_from_file_location("verdict_rerun", SCRIPT)
verdict = importlib.util.module_from_spec(spec)
spec.loader.exec_module(verdict)

REPOSITORY = "example/fixture"
REPO = "repos/" + REPOSITORY
REVIEWER = 357558349
HEAD, OLD = "a" * 40, "b" * 40
NUMBER, RUN, GATE = 104, 9001, 77
PULL = f"{REPO}/pulls/{NUMBER}"
QUERY = f"event=pull_request&head_sha={HEAD}&per_page=100"
RUNS = f"{REPO}/actions/workflows/ci.yml/runs?{QUERY}"
JOBS = f"{REPO}/actions/runs/{RUN}/jobs?filter=latest&per_page=100"
RERUN = f"{REPO}/actions/jobs/{GATE}/rerun"


def event(body=f"VERDICT: GO {HEAD}", author=REVIEWER, action="created", pr=True):
    issue = {"number": NUMBER, **({"pull_request": {"url": PULL}} if pr else {})}
    return {
        "action": action,
        "issue": issue,
        "comment": {"id": 5, "user": {"id": author}, "body": body},
    }


def run(number=1, status="completed", sha=HEAD, run_id=RUN):
    return {
        "id": run_id,
        "run_number": number,
        "path": ".github/workflows/ci.yml",
        "event": "pull_request",
        "head_sha": sha,
        "status": status,
        "pull_requests": [{"number": NUMBER}],
    }


def job(name, conclusion, job_id=1):
    return {"id": job_id, "name": name, "conclusion": conclusion}


class VerdictRerunTest(unittest.TestCase):
    def rerun(
        self,
        body=f"VERDICT: GO {HEAD}",
        author=REVIEWER,
        action="created",
        pr=True,
        head=HEAD,
        head_repo=REPOSITORY,
        state="open",
        runs=None,
        jobs=None,
    ):
        if jobs is None:
            jobs = [job("checks (lint)", "success"), job("ci-gate", "failure", GATE)]
        responses = {
            PULL: {
                "number": NUMBER,
                "state": state,
                "head": {"sha": head, "repo": head_repo and {"full_name": head_repo}},
            },
            RUNS: {"workflow_runs": [run()] if runs is None else runs},
            JOBS: [{"jobs": jobs}],
        }
        calls = []

        def github(*args, parse=True):
            calls.append(args)
            if args[:2] == ("--method", "POST"):
                self.assertFalse(parse)
                return None
            return responses[args[-1]]

        with patch.object(verdict, "github", github):
            event_body = event(body, author, action, pr)
            try:
                result = verdict.rerun(event_body, REPOSITORY, {REVIEWER})
            except verdict.Skip as reason:
                result = reason
        return result, calls

    def assert_skipped(self, reason, **options):
        result, calls = self.rerun(**options)
        self.assertIsInstance(result, verdict.Skip)
        self.assertRegex(str(result), reason)
        self.assertNotIn(("--method", "POST", RERUN), calls)
        return calls

    def test_go_on_current_head_reruns_only_the_failed_gate(self):
        result, calls = self.rerun(
            body=f"VERDICT: GO {HEAD}\n\nReviewed the full diff.",
            runs=[run(1, run_id=1), run(2), run(3, sha=OLD, run_id=3)],
        )
        self.assertEqual(
            calls,
            [
                (PULL,),
                (RUNS,),
                ("--paginate", "--slurp", JOBS),
                ("--method", "POST", RERUN),
            ],
        )
        self.assertIn(f"job {GATE} of run {RUN} for PR #{NUMBER}", result)

    def test_wrong_author_makes_no_api_call(self):
        calls = self.assert_skipped("is not a reviewer", author=REVIEWER + 1)
        self.assertEqual(calls, [])
        self.assertEqual(self.assert_skipped("is not a reviewer", author=None), [])

    def test_malformed_sha_is_ignored(self):
        for sha in (HEAD[:7], HEAD.upper(), HEAD + "a", "g" * 40):
            with self.subTest(sha=sha):
                calls = self.assert_skipped(
                    "single 'VERDICT: GO <sha>'", body="VERDICT: GO " + sha
                )
                self.assertEqual(calls, [])

    def test_stale_head_is_ignored(self):
        calls = self.assert_skipped(
            f"GO names {OLD} but PR #{NUMBER} head is {HEAD}", body=f"VERDICT: GO {OLD}"
        )
        self.assertEqual(calls, [(PULL,)])

    def test_no_go_is_ignored(self):
        calls = self.assert_skipped("single", body=f"VERDICT: NO_GO {HEAD}")
        self.assertEqual(calls, [])

    def test_extra_text_is_ignored(self):
        for body in (
            f"VERDICT: GO {HEAD} after fixes",
            f" VERDICT: GO {HEAD}",
            f"VERDICT: GO {HEAD} ",
            f"Review notes\nVERDICT: GO {HEAD}",
            f"VERDICT: GO {HEAD}\nVERDICT: NO_GO {HEAD}",
            f"verdict: go {HEAD}",
            "",
        ):
            with self.subTest(body=body):
                self.assertEqual(self.assert_skipped("single", body=body), [])

    def test_fork_pr_is_ignored(self):
        self.assert_skipped("from a fork", head_repo="someone/fixture")
        self.assert_skipped("from a fork", head_repo=None)

    def test_issue_comment_edit_and_closed_pr_are_ignored(self):
        self.assertEqual(self.assert_skipped("not a pull request", pr=False), [])
        self.assertEqual(self.assert_skipped("not newly created", action="edited"), [])
        self.assert_skipped("is not open", state="closed")

    def test_run_state_decides_whether_the_gate_reruns(self):
        cases = [
            ("no ci pull_request run", {"runs": [run(sha=OLD)]}),
            ("is in_progress", {"runs": [run(status="in_progress")]}),
            ("does not belong", {"runs": [{**run(), "pull_requests": []}]}),
            ("ci-gate concluded success", {"jobs": [job("ci-gate", "success")]}),
            ("has 0 ci-gate jobs", {"jobs": [job("checks", "failure")]}),
            (
                "other failed jobs: privacy / privacy-scan",
                {
                    "jobs": [
                        job("privacy / privacy-scan", "cancelled"),
                        job("ci-gate", "failure", GATE),
                    ]
                },
            ),
        ]
        for reason, options in cases:
            with self.subTest(reason=reason):
                self.assert_skipped(reason, **options)

    def test_main_logs_a_skip_and_fails_closed_on_api_errors(self):
        with tempfile.TemporaryDirectory() as directory:
            path = Path(directory) / "event.json"
            env = {"GITHUB_EVENT_PATH": str(path), "GITHUB_REPOSITORY": REPOSITORY}
            path.write_text(json.dumps(event(author=REVIEWER + 1)), encoding="utf-8")
            output = io.StringIO()
            with patch.dict(os.environ, env), redirect_stdout(output):
                verdict.main()
            self.assertIn("No ci-gate re-run: comment 5 author", output.getvalue())

            path.write_text(json.dumps(event()), encoding="utf-8")
            failure = subprocess.CalledProcessError(1, "gh")
            with (
                patch.dict(os.environ, env),
                patch.object(verdict, "github", side_effect=failure),
                self.assertRaises(SystemExit) as exit_,
            ):
                verdict.main()
            self.assertIn("Verdict re-run failed", str(exit_.exception.code))

    def test_reviewers_come_from_the_critical_path_policy(self):
        self.assertIn(REVIEWER, verdict.reviewer_ids())
        with tempfile.TemporaryDirectory() as directory:
            path = Path(directory) / "policy.json"
            for ids in ([], ["1"], [0], [True], None):
                with self.subTest(ids=ids):
                    policy = json.dumps({"reviewerAccountIds": ids})
                    path.write_text(policy, encoding="utf-8")
                    with self.assertRaises(ValueError):
                        verdict.reviewer_ids(path)


COMMIT_PULLS = f"{REPO}/commits/{HEAD}/pulls?per_page=100"


def dispatch_event(**run_fields):
    run = {
        "id": 4242,
        "path": ".github/workflows/ci.yml",
        "event": "workflow_dispatch",
        "head_branch": "design/phone-tables",
        "head_sha": HEAD,
        "head_repository": {"full_name": REPOSITORY},
        **run_fields,
    }
    return {"action": "completed", "workflow_run": run}


def pull(number=NUMBER, state="open", sha=HEAD, head_repo=REPOSITORY):
    repo = head_repo and {"full_name": head_repo}
    return {"number": number, "state": state, "head": {"sha": sha, "repo": repo}}


class BrowserRunRerunTest(unittest.TestCase):
    def rerun(self, event=None, pulls=None, jobs=None):
        if jobs is None:
            jobs = [job("checks (lint)", "success"), job("ci-gate", "failure", GATE)]
        responses = {
            COMMIT_PULLS: [pull()] if pulls is None else pulls,
            RUNS: {"workflow_runs": [run()]},
            JOBS: [{"jobs": jobs}],
        }
        calls = []

        def github(*args, parse=True):
            calls.append(args)
            if args[:2] == ("--method", "POST"):
                self.assertFalse(parse)
                return None
            return responses[args[-1]]

        with patch.object(verdict, "github", github):
            try:
                result = verdict.browser_rerun(event or dispatch_event(), REPOSITORY)
            except verdict.Skip as reason:
                result = reason
        return result, calls

    def assert_skipped(self, reason, **options):
        result, calls = self.rerun(**options)
        self.assertIsInstance(result, verdict.Skip)
        self.assertRegex(str(result), reason)
        self.assertNotIn(("--method", "POST", RERUN), calls)
        return calls

    def test_branch_dispatch_reruns_the_failed_gate_of_the_pr_on_that_head(self):
        pulls = [pull(1, state="closed"), pull(2, sha=OLD), pull()]
        result, calls = self.rerun(pulls=pulls)
        self.assertEqual(
            calls,
            [
                (COMMIT_PULLS,),
                (RUNS,),
                ("--paginate", "--slurp", JOBS),
                ("--method", "POST", RERUN),
            ],
        )
        self.assertIn(f"job {GATE} of run {RUN} for PR #{NUMBER} at {HEAD}", result)

    def test_other_runs_make_no_api_call(self):
        cases = [
            ("not a completed ci.yml dispatch", {"event": "pull_request"}),
            ("not a completed ci.yml dispatch", {"path": ".github/workflows/privacy.yml"}),
            ("comes from a fork", {"head_repository": {"full_name": "someone/fixture"}}),
            ("comes from a fork", {"head_repository": None}),
            ("ran on main", {"head_branch": "main"}),
        ]
        for reason, fields in cases:
            with self.subTest(fields=fields):
                calls = self.assert_skipped(reason, event=dispatch_event(**fields))
                self.assertEqual(calls, [])
        event = {**dispatch_event(), "action": "requested"}
        self.assertEqual(self.assert_skipped("not a completed", event=event), [])

    def test_only_one_open_same_repo_pr_on_the_exact_head_reruns(self):
        cases = [
            [],
            [pull(sha=OLD)],
            [pull(state="closed")],
            [pull(head_repo="someone/fixture")],
            [pull(head_repo=None)],
            [pull(1), pull(2)],
        ]
        for pulls in cases:
            with self.subTest(pulls=pulls):
                calls = self.assert_skipped("open same-repo PRs have head", pulls=pulls)
                self.assertEqual(calls, [(COMMIT_PULLS,)])

    def test_gate_state_decides_whether_it_reruns(self):
        self.assert_skipped("ci-gate concluded success", jobs=[job("ci-gate", "success")])
        self.assert_skipped(
            "other failed jobs: checks",
            jobs=[job("checks", "failure"), job("ci-gate", "failure", GATE)],
        )

    def test_main_routes_workflow_run_events_and_fails_closed(self):
        with tempfile.TemporaryDirectory() as directory:
            path = Path(directory) / "event.json"
            env = {
                "GITHUB_EVENT_PATH": str(path),
                "GITHUB_REPOSITORY": REPOSITORY,
                "GITHUB_EVENT_NAME": "workflow_run",
            }
            path.write_text(json.dumps(dispatch_event(head_branch="main")), encoding="utf-8")
            output = io.StringIO()
            with patch.dict(os.environ, env), redirect_stdout(output):
                verdict.main()
            self.assertIn("No ci-gate re-run: run 4242 ran on main", output.getvalue())

            path.write_text(json.dumps(dispatch_event()), encoding="utf-8")
            failure = subprocess.CalledProcessError(1, "gh")
            with (
                patch.dict(os.environ, env),
                patch.object(verdict, "github", side_effect=failure),
                self.assertRaises(SystemExit) as exit_,
            ):
                verdict.main()
            self.assertIn("Verdict re-run failed", str(exit_.exception.code))


if __name__ == "__main__":
    unittest.main()
