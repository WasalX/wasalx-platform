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
GO = f"VERDICT: GO {HEAD}\nFindings: none"
FINDINGS = (
    r"GO verdict in comment 5 must state `Findings: none`; "
    r"a GO cannot carry findings \(#1470\)"
)
NUMBER, RUN, GATE = 104, 9001, 77
HEAD_REF, BASE_REF = "test/verdict", "main"
PULL = f"{REPO}/pulls/{NUMBER}"
QUERY = f"event=pull_request&head_sha={HEAD}&per_page=100"
RUNS = f"{REPO}/actions/workflows/ci.yml/runs?{QUERY}"
JOBS = f"{REPO}/actions/runs/{RUN}/jobs?filter=latest&per_page=100"
RERUN = f"{REPO}/actions/jobs/{GATE}/rerun"
COMMENTS = f"{REPO}/issues/{NUMBER}/comments"
COMMENTS_PAGE = f"{COMMENTS}?per_page=100"
TIME = "2026-01-01T00:00:00Z"


def event(body=GO, author=REVIEWER, action="created", pr=True, previous=None):
    issue = {"number": NUMBER, **({"pull_request": {"url": PULL}} if pr else {})}
    return {
        "action": action,
        "issue": issue,
        "comment": {"id": 5, "user": {"id": author}, "body": body},
        **({"changes": {"body": {"from": previous}}} if previous is not None else {}),
    }


def run(number=1, status="completed", sha=HEAD, run_id=RUN, pr_number=NUMBER, attempt=1):
    return {
        "id": run_id,
        "run_number": number,
        "path": ".github/workflows/ci.yml",
        "event": "pull_request",
        "head_sha": sha,
        "head_branch": HEAD_REF,
        "status": status,
        "run_attempt": attempt,
        "pull_requests": [{"number": pr_number, "base": {"ref": BASE_REF}}],
    }


def job(name, conclusion, job_id=1, status="completed"):
    return {"id": job_id, "name": name, "conclusion": conclusion, "status": status}


def comment(body=GO, comment_id=5):
    return {
        "id": comment_id,
        "user": {"id": REVIEWER},
        "body": body,
        "created_at": TIME,
        "updated_at": TIME,
    }


PASSING = [job("checks (lint)", "success"), job("ci-gate", "success", GATE)]


class VerdictRerunTest(unittest.TestCase):
    def rerun(
        self,
        body=GO,
        author=REVIEWER,
        action="created",
        pr=True,
        head=HEAD,
        head_repo=REPOSITORY,
        state="open",
        runs=None,
        jobs=None,
        previous=None,
        history=None,
        active=False,
        clock=None,
        moved=False,
        concurrent_rerun=False,
    ):
        if jobs is None:
            jobs = [job("checks (lint)", "success"), job("ci-gate", "failure", GATE)]
        responses = {
            PULL: {
                "number": NUMBER,
                "state": state,
                "head": {"sha": head, "ref": HEAD_REF, "repo": head_repo and {"full_name": head_repo}},
                "base": {"ref": BASE_REF},
            },
            RUNS: [{"workflow_runs": [run()] if runs is None else runs}],
            JOBS: [{"jobs": jobs}],
        }
        calls = []
        comments = [comment(body)] if history is None else list(history)

        def github(*args, parse=True):
            calls.append(args)
            if args[-1] == COMMENTS_PAGE:
                return [comments]
            if args[:2] == ("--method", "POST") and args[2] == COMMENTS:
                receipt_body = next(arg.removeprefix("body=") for arg in args if arg.startswith("body="))
                comments.append({
                    **comment(receipt_body, 99),
                    "user": {"login": "github-actions[bot]", "type": "Bot"},
                })
                return None
            if args[:2] == ("--method", "POST"):
                self.assertFalse(parse)
                if concurrent_rerun and args[2] == RERUN:
                    raise subprocess.CalledProcessError(1, "gh")
                return None
            if moved and args[-1] == PULL and calls.count((PULL,)) > 1:
                original = responses[PULL]
                return {**original, "head": {**original["head"], "sha": OLD}}
            if concurrent_rerun and args[-1] == RUNS and ("--method", "POST", RERUN) in calls:
                return [{"workflow_runs": [run(attempt=2)]}]
            if active and args[-1] == RUNS and calls.count(("--paginate", "--slurp", RUNS)) == 1:
                return [{"workflow_runs": [run(status="in_progress")]}]
            if active and args[-1] == JOBS and calls.count(("--paginate", "--slurp", JOBS)) == 1:
                return [{"jobs": [job("ci-gate", None, GATE, status="in_progress")]}]
            return responses[args[-1]]

        with (
            patch.object(verdict, "github", github),
            patch.object(verdict.review, "github", github),
            patch("time.sleep"),
            patch("time.monotonic", side_effect=clock, return_value=0),
        ):
            event_body = event(body, author, action, pr, previous)
            try:
                if action in {"edited", "deleted"} and history is not None:
                    verdict.record_withdrawal(event_body, REPOSITORY, {REVIEWER})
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
            body=f"{GO}\n\nReviewed the full diff.",
            runs=[run(1, run_id=1), run(2), run(3, sha=OLD, run_id=3)],
        )
        self.assertEqual(
            calls,
            [
                (PULL,),
                ("--paginate", "--slurp", RUNS),
                ("--paginate", "--slurp", JOBS),
                ("--paginate", "--slurp", COMMENTS_PAGE),
                (PULL,),
                ("--method", "POST", RERUN),
            ],
        )
        self.assertIn(f"job {GATE} of run {RUN} for PR #{NUMBER}", result)

    def test_wrong_author_makes_no_api_call(self):
        calls = self.assert_skipped("is not a reviewer", author=REVIEWER + 1)
        self.assertEqual(calls, [])
        self.assertEqual(self.assert_skipped("is not a reviewer", author=None), [])

    def assert_withdrawn(self, reason, **options):
        """An invalid or NO_GO newest verdict re-runs a passing gate only."""
        calls = self.assert_skipped(
            f"ci-gate concluded failure; no admission to withdraw.*{reason}",
            **options,
        )
        self.assertEqual(calls[0], (PULL,))
        result, calls = self.rerun(jobs=PASSING, **options)
        self.assertRegex(result, f"Requested ci-gate reevaluation.*job {GATE} of run {RUN}.*{reason}")
        self.assertIn(("--method", "POST", RERUN), calls)

    def test_malformed_sha_withdraws_admission(self):
        for sha in (HEAD[:7], HEAD.upper(), HEAD + "a", "g" * 40):
            with self.subTest(sha=sha):
                self.assert_withdrawn("malformed verdict", body="VERDICT: GO " + sha)

    def test_stale_head_reevaluates_the_passing_gate(self):
        self.assert_withdrawn(
            f"GO on {OLD} does not name the current head {HEAD}",
            body=f"VERDICT: GO {OLD}\nFindings: none",
        )

    def test_go_must_state_findings_none(self):
        for body in (
            f"VERDICT: GO {HEAD}",
            f"VERDICT: GO {HEAD}\nFindings: 1. rename the helper",
            f"{GO}\nFindings: none",
            f"{GO}\nFindings: 2 nits",
            f"VERDICT: GO {HEAD}\nfindings: none",
            f"{GO}\n- **Findings:** 1. rename the helper",
            f"{GO}\nfindings : 1 nit",
            f"VERDICT: GO {HEAD}\n```\nFindings: none\n```",
            f"VERDICT: GO {HEAD}\n\n    Findings: none",
            f"VERDICT: GO {HEAD}\n<!-- Findings: none -->",
            f"VERDICT: GO {HEAD}\n> Findings: none",
            f"VERDICT: GO {HEAD}\nFindings: <!-- note -->none",
            f"VERDICT: GO {HEAD}\n \tFindings: none",
            f"{GO}\n1. **Findings:** 2 nits",
            f"{GO}\n`Findings`： 2 nits",
            f"{GO}\nFin\u200bdings: 2 nits",
            f"{GO}\n**Findings (non-blocking; none needs a change before merge)**",
        ):
            with self.subTest(body=body):
                self.assert_withdrawn(FINDINGS, body=body)
        for body in (
            f"VERDICT: GO {HEAD}\n  Findings: none  ",
            f"VERDICT: GO {HEAD}\r\nFindings: none\r\n",
            f"{GO}\n```\nVERDICT: NO_GO {OLD}\nFindings: 1. rename\n```",
            f"{GO}\n> Findings: 2 nits",
            f"\n<!-- second review -->\n{GO}",
            f"VERDICT: GO {HEAD}\n<!--\n```\n-->\nFindings: none",
        ):
            with self.subTest(body=body):
                result, _ = self.rerun(body=body)
                self.assertIn(f"job {GATE} of run {RUN}", result)

    def test_verdict_rules_come_from_the_ci_gate_verifier(self):
        self.assertEqual(Path(verdict.review.__file__).name, "critical-review.py")
        self.assertEqual(verdict.review.parse_verdict(GO, 5), ("GO", HEAD))
        with self.assertRaisesRegex(ValueError, FINDINGS):
            verdict.review.parse_verdict(f"VERDICT: GO {HEAD}", 5)
        with self.assertRaisesRegex(ValueError, "malformed verdict in comment 5"):
            verdict.review.parse_verdict(f"Notes\n{GO}", 5)

    def test_no_go_withdraws_admission(self):
        for sha in (HEAD, OLD):
            with self.subTest(sha=sha):
                self.assert_withdrawn("NO_GO", body=f"VERDICT: NO_GO {sha}")
        body = f"\ufeffVERDICT: NO_GO {HEAD}"
        self.assert_withdrawn("NO_GO", body=body, history=[comment(comment_id=4), comment(body)])

    def test_extra_text_withdraws_admission(self):
        for body in (
            f"VERDICT: GO {HEAD} after fixes",
            f" VERDICT: GO {HEAD}",
            f"VERDICT: GO {HEAD} ",
            f"Review notes\nVERDICT: GO {HEAD}\nFindings: none",
            f"{GO}\nVERDICT: NO_GO {HEAD}",
            f"VER<!-- note -->DICT: GO {HEAD}\nFindings: none",
        ):
            with self.subTest(body=body):
                self.assert_withdrawn("malformed verdict", body=body)

    def test_comment_without_a_verdict_is_ignored(self):
        for body in (
            f"verdict: go {HEAD}",
            "",
            f"Earlier verdict:\n```\n{GO}\n```",
            f"> {GO}",
            f"<!-- {GO} -->",
        ):
            with self.subTest(body=body):
                self.assertEqual(self.assert_skipped("carries no verdict", body=body), [])

    def test_edits_and_deletions_refresh_the_gate(self):
        older = comment(comment_id=4)
        self.assert_withdrawn(
            "comment 5 was withdrawn", action="edited", previous=f"VERDICT: NO_GO {HEAD}",
            history=[older, comment()],
        )
        self.assert_withdrawn(
            "comment 5 was withdrawn", action="edited", body=f"VERDICT: GO {HEAD}",
            history=[older, comment(f"VERDICT: GO {HEAD}")],
        )
        self.assert_withdrawn("comment 5 was withdrawn", action="deleted", history=[older])
        self.assert_withdrawn(
            "comment 5 was withdrawn",
            action="edited",
            body="Withdrawn",
            previous=GO,
            history=[older, comment("Withdrawn")],
        )
        self.assertEqual(
            self.assert_skipped("carries no verdict", action="deleted", body="Notes"),
            [],
        )

    def test_fork_pr_is_ignored(self):
        self.assert_skipped("from a fork", head_repo="someone/fixture")
        self.assert_skipped("from a fork", head_repo=None)

    def test_other_actions_issues_and_closed_prs_are_ignored(self):
        self.assertEqual(self.assert_skipped("not a pull request", pr=False), [])
        self.assertEqual(self.assert_skipped("was pinned", action="pinned"), [])
        self.assert_skipped("is not open", state="closed")
        self.assert_skipped("is not open", state="closed", body=f"VERDICT: NO_GO {HEAD}")
        self.assert_skipped("from a fork", head_repo=None, action="deleted")

    def test_closed_pr_keeps_its_withdrawal_if_reopened(self):
        calls = self.assert_skipped(
            "is not open", action="deleted", state="closed",
            history=[comment(comment_id=4)],
        )
        self.assertIn(
            ("--method", "POST", COMMENTS, "-f", "body=WasalX review withdrawal: 5"),
            calls,
        )

    def test_run_state_decides_whether_the_gate_reruns(self):
        cases = [
            ("no ci pull_request run", {"runs": [run(sha=OLD)]}),
            ("will read the verdict", {"runs": [run(status="in_progress")], "jobs": []}),
            (
                "will read the verdict",
                {"runs": [run(status="in_progress")], "jobs": [job("ci-gate", None, GATE, status="pending")]},
            ),
            ("no ci pull_request run", {"runs": [{**run(), "pull_requests": []}]}),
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

    def test_active_gate_is_reevaluated_after_it_publishes_the_old_result(self):
        result, calls = self.rerun(body=f"VERDICT: NO_GO {HEAD}", jobs=PASSING, active=True)
        self.assertIn(f"job {GATE} of run {RUN} for PR #{NUMBER}", result)
        self.assertEqual(calls.count(("--paginate", "--slurp", JOBS)), 2)
        self.assertIn(("--method", "POST", RERUN), calls)

    def test_active_gate_can_be_cancelled_and_reevaluated(self):
        result, calls = self.rerun(
            body=f"VERDICT: NO_GO {HEAD}", active=True, clock=[0, 61, 61],
            jobs=[job("ci-gate", "cancelled", GATE)],
        )
        cancel = ("--method", "POST", f"{REPO}/actions/runs/{RUN}/cancel")
        retry = ("--method", "POST", RERUN)
        self.assertLess(calls.index(cancel), calls.index(retry))
        self.assertIn(f"job {GATE} of run {RUN}", result)

    def test_superseded_event_leaves_an_active_ci_run_intact(self):
        _, calls = self.rerun(
            body=f"VERDICT: NO_GO {HEAD}",
            history=[comment(f"VERDICT: NO_GO {HEAD}"), comment(comment_id=6)],
            active=True,
            clock=[0, 61, 61],
        )
        self.assertFalse(any(call[:2] == ("--method", "POST") for call in calls))

    def test_valid_go_leaves_an_active_ci_run_intact(self):
        _, calls = self.rerun(active=True, clock=[0, 61, 61], jobs=PASSING)
        self.assertFalse(any(call[:2] == ("--method", "POST") for call in calls))

    def test_moved_head_is_not_reevaluated(self):
        self.assert_skipped("changed during CI", body=f"VERDICT: NO_GO {HEAD}", jobs=PASSING, moved=True)

    def test_an_already_requested_newer_attempt_owns_reevaluation(self):
        result, calls = self.rerun(body=f"VERDICT: NO_GO {HEAD}", jobs=PASSING, concurrent_rerun=True)
        self.assertIsInstance(result, verdict.Skip)
        self.assertIn("already has a newer CI attempt", str(result))
        self.assertEqual(calls.count(("--method", "POST", RERUN)), 1)

    def test_another_pr_at_the_same_sha_cannot_supersede_this_prs_gate(self):
        result, calls = self.rerun(
            body=f"VERDICT: NO_GO {HEAD}",
            runs=[run(), run(number=2, run_id=RUN + 1, pr_number=NUMBER + 1)],
            jobs=PASSING,
        )
        self.assertIn(f"job {GATE} of run {RUN} for PR #{NUMBER}", result)
        self.assertIn(("--method", "POST", RERUN), calls)

    def test_authorization_for_all_comment_events(self):
        for action in ("created", "edited", "deleted"):
            with self.subTest(action=action):
                self.assertEqual(self.assert_skipped("is not a reviewer", author=REVIEWER + 1, action=action), [])
                route = verdict.authorize(event(action=action), {REVIEWER})
                self.assertEqual(route, "reevaluate" if action == "created" else "withdraw")

    def test_result_describes_a_request_not_a_completed_gate(self):
        result, _ = self.rerun(body=f"VERDICT: NO_GO {HEAD}", jobs=PASSING)
        self.assertIn("Requested ci-gate reevaluation", result)
        self.assertNotIn("withdrew admission", result)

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


if __name__ == "__main__":
    unittest.main()
