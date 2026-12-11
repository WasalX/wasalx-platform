import importlib.util
import io
import json
import os
from pathlib import Path
import subprocess
import tempfile
import unittest
from contextlib import redirect_stderr, redirect_stdout
from unittest.mock import patch


SCRIPT = Path(__file__).resolve().parents[1] / ".github/verdict-rerun.py"
spec = importlib.util.spec_from_file_location("verdict_rerun", SCRIPT)
verdict = importlib.util.module_from_spec(spec)
spec.loader.exec_module(verdict)
review = verdict.review

REPOSITORY = "example/fixture"
REPO = "repos/" + REPOSITORY
SERVER = "https://example.com"
ACCOUNT = 12345
NUMBER, RUN, GATE = 104, 9001, 77
HEAD, OLD = "a" * 40, "b" * 40
HEAD_REF, BASE_REF = "test/verdict", "main"
TARGET = (HEAD, HEAD_REF, BASE_REF)
GO_LINE = f"VERDICT: GO {HEAD}"
GO = f"{GO_LINE}\nFindings: none"
PULL_URL = f"{SERVER}/{REPOSITORY}/pull/{NUMBER}"
PULL = f"{REPO}/pulls/{NUMBER}"
RUNS = f"{REPO}/actions/workflows/ci.yml/runs?event=pull_request&head_sha={HEAD}&per_page=100"
JOBS = f"{REPO}/actions/runs/{RUN}/jobs?filter=latest&per_page=100"
RERUN = f"{REPO}/actions/jobs/{GATE}/rerun"
STATUSES = f"{REPO}/commits/{HEAD}/statuses?per_page=100"


def pr(head=HEAD, head_repo=REPOSITORY, state="open"):
    return {
        "number": NUMBER,
        "state": state,
        "head": {
            "sha": head,
            "ref": HEAD_REF,
            "repo": head_repo and {"full_name": head_repo},
        },
        "base": {"ref": BASE_REF, "repo": {"full_name": REPOSITORY}},
    }


def run(
    number=1, status="completed", sha=HEAD, run_id=RUN, pr_number=NUMBER, attempt=1
):
    return {
        "id": run_id,
        "run_number": number,
        "path": ".github/workflows/ci.yml",
        "event": "pull_request",
        "head_sha": sha,
        "head_branch": HEAD_REF,
        "status": status,
        "run_attempt": attempt,
        "repository": {"full_name": REPOSITORY},
        "head_repository": {"full_name": REPOSITORY},
        "pull_requests": [
            {
                "number": pr_number,
                "base": {"ref": BASE_REF},
                "head": {"ref": HEAD_REF, "sha": sha},
            }
        ],
    }


def job(name, conclusion, job_id=1, status="completed"):
    return {
        "id": job_id,
        "name": name,
        "conclusion": conclusion,
        "status": status,
        "run_id": RUN,
        "run_attempt": 1,
        "head_sha": HEAD,
    }


def decision(kind="GO", status_id=5, account=ACCOUNT, head=HEAD, number=NUMBER):
    records = {
        "GO": ("success", "GO (Findings: none)"),
        "NOT_REQUIRED": ("success", "review not required"),
        "NO_GO": ("failure", "NO_GO"),
        "WITHDRAWN": ("failure", "WITHDRAWN"),
    }
    state, description = records[kind]
    return {
        "id": status_id,
        "sha": head,
        "context": "review-verdict",
        "state": state,
        "description": f"PR #{number}: {description} at {head}",
        "target_url": f"{SERVER}/{REPOSITORY}/pull/{number}",
        "creator": {"id": account, "type": "Bot"},
        "sender": {"id": account, "type": "Bot"},
        "repository": {"full_name": REPOSITORY},
    }


CI_LINT = job("checks (lint)", "success")
FAILED_GATE = job("ci-gate", "failure", GATE)
PASSING_GATE = job("ci-gate", "success", GATE)


class ReviewRecordTest(unittest.TestCase):
    def test_candidate_from_same_source_head_is_bound_to_protected_test_merge(self):
        candidate = "c" * 40
        row = pr()
        row["base"].update(sha=OLD, repo={"full_name": REPOSITORY, "default_branch": BASE_REF})
        row.update(merge_commit_sha=candidate, mergeable=True)
        with patch.object(review, "github", return_value={"sha": candidate, "tree": {"sha": HEAD}, "parents": [{"sha": OLD}, {"sha": HEAD}]}):
            scope = review.admission_scope(row, NUMBER, REPOSITORY)
        self.assertEqual((scope.head, scope.base, scope.candidate), (HEAD, OLD, candidate))
        row["base"]["ref"] = "other"
        with self.assertRaisesRegex(ValueError, "protected target"):
            review.admission_scope(row, NUMBER, REPOSITORY)

    def parse(self, source):
        return review.parse_review_record(source, HEAD, PULL_URL)

    def prepare(self, record, critical=True, moved=False):
        snapshot = (TARGET, OLD, 1)
        snapshots = [
            snapshot,
            ((OLD, HEAD_REF, BASE_REF), OLD, 1) if moved else snapshot,
        ]
        with (
            patch.object(review, "pr_snapshot", side_effect=snapshots),
            patch.object(
                review,
                "critical_changes",
                return_value={"infra/production"} if critical else set(),
            ),
            redirect_stderr(io.StringIO()),
        ):
            return review.prepare_status(REPO, NUMBER, HEAD, SERVER, record)

    def test_go_is_a_closed_source_record_with_an_optional_evidence_line(self):
        evidence = f"{PULL_URL}#issuecomment-3"
        for source, expected in (
            (GO, PULL_URL),
            (GO + "\n", PULL_URL),
            (GO.replace("\n", "\r\n") + "\r\n", PULL_URL),
            (GO + f"\nEvidence: {evidence}\n", evidence),
        ):
            with self.subTest(source=source):
                self.assertEqual(self.parse(source), ("GO", expected))
        result = self.prepare(GO + f"\nEvidence: {evidence}")
        self.assertEqual(result["context"], "review-verdict")
        self.assertEqual(result["target_url"], evidence)
        self.assertEqual(result["state"], "success")
        self.assertEqual(review.status_decision(result, NUMBER, HEAD, PULL_URL), "GO")

    def test_every_noncanonical_go_is_rejected_by_parser_and_prepared_as_failure(self):
        for source in (
            GO_LINE,
            f"{GO_LINE}\nFindings: 1. rename the helper",
            f"{GO}\nFindings: none",
            f"{GO}\nFindings: 2 nits",
            f"{GO_LINE}\nfindings: none",
            f"{GO}\n- **Findings:** 1. rename the helper",
            f"{GO}\nfindings : 1 nit",
            f"{GO_LINE}\n```\nFindings: none\n```",
            f"{GO_LINE}\n~~~md\nFindings: none\n~~~",
            f"{GO_LINE}\n\n    Findings: none",
            f"{GO_LINE}\n\tFindings: none",
            f"{GO_LINE}\n<!-- Findings: none -->",
            f"{GO_LINE}\n> Findings: none",
            f"{GO_LINE}\nFindings: <!-- note -->none",
            f"{GO_LINE}\n \tFindings: none",
            f"{GO_LINE}\n  Findings: none  ",
            f"{GO}\n1. **Findings:** 2 nits",
            f"{GO}\n`Findings`： 2 nits",
            f"{GO}\nFin\u200bdings: 2 nits",
            f"{GO}\nFindings&#58; 2 nits",
            f"{GO}\n<strong>Findings</strong>: 2 nits",
            f"{GO}\n**Findings (non-blocking)**",
            f"{GO}\n    Findings: a defect",
            f"{GO_LINE}\n> An old review\nFindings: none",
            f"{GO_LINE}\n`An old review\nFindings: none\nends here`",
            f"{GO}\n- Rename the helper",
            f"{GO}\n[Findings](https://example.com): a defect",
            f"{GO}\nFind**ings**: a defect",
            f"[VERDICT](https://example.com): GO {HEAD}\nFindings: none",
            f"{GO}\nVERDICT: NO_GO {HEAD}",
            f"\n<!-- second review -->\n{GO}",
            f"\ufeff{GO}",
            f" {GO}",
            f"Review notes\n{GO}",
            f"Earlier verdict:\n```\n{GO}\n```",
            f"VER<!-- note -->DICT: GO {HEAD}\nFindings: none",
            f"VERDICT: GO {HEAD} after fixes\nFindings: none",
            f"{GO}\nEvidence: {PULL_URL}1#issuecomment-3",
            f"{GO}\nEvidence: [{PULL_URL}]({PULL_URL})",
            f"{GO}\nEvidence: {PULL_URL}\nEvidence: {PULL_URL}#issuecomment-3",
            *(
                f"VERDICT: GO {sha}\nFindings: none"
                for sha in (HEAD[:7], HEAD.upper(), HEAD + "a", "g" * 40)
            ),
        ):
            with self.subTest(source=source):
                with self.assertRaises(ValueError):
                    self.parse(source)
                result = self.prepare(source)
                self.assertEqual(result["state"], "failure")
                self.assertEqual(
                    review.status_decision(result, NUMBER, HEAD, PULL_URL), "INVALID"
                )

    def test_stale_review_fails_without_commit_or_tree_reads(self):
        with patch.object(review, "github") as github:
            with self.assertRaisesRegex(ValueError, "does not name the current head"):
                self.parse(GO.replace(HEAD, OLD))
            with self.assertRaisesRegex(ValueError, "does not name the current head"):
                review.status_decision(decision(head=OLD), NUMBER, HEAD, PULL_URL)
            github.assert_not_called()

    def test_status_preparation_checks_scope_and_snapshot(self):
        neutral = self.prepare(None, critical=False)
        self.assertEqual(neutral["state"], "success")
        self.assertEqual(
            review.status_decision(neutral, NUMBER, HEAD, PULL_URL), "NOT_REQUIRED"
        )
        self.assertEqual(self.prepare(GO, critical=False)["state"], "failure")
        with self.assertRaisesRegex(ValueError, "needs a review record"):
            self.prepare(None)
        with self.assertRaisesRegex(ValueError, "changed during status preparation"):
            self.prepare(GO, moved=True)
        for kind in ("NO_GO", "WITHDRAWN"):
            result = self.prepare(f"VERDICT: {kind} {HEAD}")
            self.assertEqual(result["state"], "failure")
            self.assertEqual(
                review.status_decision(result, NUMBER, HEAD, PULL_URL), kind
            )

    def test_review_app_account_id_requires_a_positive_integer(self):
        self.assertEqual(review.app_account_id(str(ACCOUNT)), ACCOUNT)
        for account in ("", "0", " 1", "1.0", "a"):
            with self.subTest(account=account), self.assertRaises(ValueError):
                review.app_account_id(account)


class VerdictRerunTest(unittest.TestCase):
    def test_ci_completion_routes_the_exact_attempt_for_reconciliation(self):
        completed = run() | {"conclusion": "failure"}
        event = {
            "action": "completed",
            "repository": {"full_name": REPOSITORY},
            "workflow_run": completed,
        }
        target = verdict.authorize(event, REPOSITORY, SERVER, ACCOUNT)
        self.assertEqual((target.number, target.run), (NUMBER, (RUN, 1)))

    def run_event(
        self,
        event=None,
        live_pr=None,
        statuses=None,
        runs=None,
        jobs=None,
        newer_statuses=None,
        active=False,
        clock=None,
        moved=False,
        concurrent_rerun=False,
    ):
        event = decision() if event is None else event
        responses = {
            PULL: pr() if live_pr is None else live_pr,
            RUNS: [{"workflow_runs": [run()] if runs is None else runs}],
            JOBS: [{"jobs": [CI_LINT, FAILED_GATE] if jobs is None else jobs}],
        }
        calls = []

        def github(*args, parse=True):
            calls.append(args)
            if args[-1] == STATUSES:
                if (
                    newer_statuses is not None
                    and sum(call[-1] == STATUSES for call in calls) > 1
                ):
                    return [newer_statuses]
                return [[decision()] if statuses is None else statuses]
            if args[:2] == ("--method", "POST"):
                self.assertFalse(parse)
                self.assertEqual(args[2], RERUN)
                if concurrent_rerun:
                    raise subprocess.CalledProcessError(1, "gh")
                return None
            if moved and args[-1] == PULL and calls.count((PULL,)) > 1:
                return pr(head=OLD)
            if (
                concurrent_rerun
                and args[-1] == RUNS
                and ("--method", "POST", RERUN) in calls
            ):
                return [{"workflow_runs": [run(attempt=2)]}]
            endpoint = args[-1]
            if active and sum(call[-1] == endpoint for call in calls) == 1:
                if endpoint == RUNS:
                    return [{"workflow_runs": [run(status="in_progress")]}]
                if endpoint == JOBS:
                    return [
                        {"jobs": [job("ci-gate", None, GATE, status="in_progress")]}
                    ]
            return responses[endpoint]

        with (
            patch.object(review, "github", github),
            patch("time.sleep"),
            patch("time.monotonic", side_effect=clock, return_value=0),
        ):
            try:
                result = verdict.rerun(event, REPOSITORY, SERVER, ACCOUNT)
            except (verdict.Skip, ValueError) as reason:
                result = reason
        return result, calls

    def assert_untouched(self, reason, **options):
        result, calls = self.run_event(**options)
        self.assertIsInstance(result, (verdict.Skip, ValueError))
        self.assertRegex(str(result), reason)
        self.assertFalse(any(call[:2] == ("--method", "POST") for call in calls))
        return calls

    def test_go_reruns_only_the_current_prs_failed_gate(self):
        result, calls = self.run_event(
            runs=[
                run(1, run_id=1),
                run(2),
                run(3, sha=OLD, run_id=3),
                run(4, run_id=4, pr_number=NUMBER + 1),
            ]
        )
        self.assertEqual(
            calls,
            [
                (PULL,),
                ("--paginate", "--slurp", STATUSES),
                ("--paginate", "--slurp", RUNS),
                ("--paginate", "--slurp", JOBS),
                ("--paginate", "--slurp", RUNS),
                (PULL,),
                ("--paginate", "--slurp", STATUSES),
                ("--method", "POST", RERUN),
            ],
        )
        self.assertIn(f"job {GATE} of run {RUN} for PR #{NUMBER}", result)

    def test_bad_or_denied_events_make_no_api_call(self):
        for event, reason in (
            (decision(account=ACCOUNT + 1), "not the reviewer App"),
            (
                decision() | {"sender": {"id": ACCOUNT, "type": "User"}},
                "not the reviewer App",
            ),
            (
                decision() | {"repository": {"full_name": "fork/fixture"}},
                "different repository",
            ),
            (decision() | {"context": "any"}, "does not grant admission"),
            (decision("NO_GO"), "does not grant admission"),
            (decision("WITHDRAWN"), "does not grant admission"),
            (decision() | {"target_url": SERVER + "/fork/fixture/pull/1"}, "no PR"),
            (decision() | {"description": f"PR #{NUMBER}: GO at {HEAD}"}, "malformed"),
            (
                decision() | {"description": decision()["description"] + " extra"},
                "malformed",
            ),
            (decision() | {"sha": OLD}, "does not name the current head"),
        ):
            with self.subTest(event=event):
                self.assertEqual(self.assert_untouched(reason, event=event), [])

    def test_superseded_event_leaves_an_active_ci_run_intact(self):
        calls = self.assert_untouched(
            "newer reviewer App decision",
            statuses=[decision("NO_GO", status_id=6), decision()],
            active=True,
            clock=[0, 61],
        )
        self.assertNotIn(("--paginate", "--slurp", RUNS), calls)

    def test_valid_go_leaves_an_active_ci_run_intact(self):
        self.assert_untouched(
            "ci-gate concluded success", active=True, jobs=[CI_LINT, PASSING_GATE]
        )
        self.assert_untouched("still active", active=True, clock=[0, 61])

    def test_go_superseded_after_run_read_never_reruns_the_gate(self):
        self.assert_untouched(
            "newer reviewer App decision",
            newer_statuses=[decision("WITHDRAWN", status_id=6)],
        )

    def test_withdrawal_blocks_native_admission_before_or_after_ci_publishes_success(
        self,
    ):
        go, withdrawal = decision(), decision("WITHDRAWN", status_id=6)
        for phase in ("ci-gate is publishing", "ci-gate has published"):
            with self.subTest(phase=phase):
                with patch.object(review, "github", return_value=[[go]]):
                    snapshot = review.latest_review_status(REPO, NUMBER, HEAD, ACCOUNT)
                self.assertEqual(
                    review.status_decision(snapshot, NUMBER, HEAD, PULL_URL), "GO"
                )
                with patch.object(review, "github", return_value=[[withdrawal], [go]]):
                    latest = review.latest_review_status(REPO, NUMBER, HEAD, ACCOUNT)
                self.assertEqual(
                    review.status_decision(latest, NUMBER, HEAD, PULL_URL), "WITHDRAWN"
                )
                # GitHub requires the bound status independently of cached ci-gate success.
                self.assertEqual(latest["state"], "failure")
                self.assert_untouched(
                    "does not grant admission", event=withdrawal, jobs=[PASSING_GATE]
                )

    def test_a_foreign_status_cannot_replace_the_app_decision(self):
        self.assert_untouched(
            "newer reviewer App decision",
            statuses=[
                decision(account=ACCOUNT + 1, status_id=7),
                decision("NO_GO", status_id=6),
                decision(),
            ],
        )
        self.assert_untouched(
            "needs a reviewer App status", statuses=[decision(account=ACCOUNT + 1)]
        )

    def test_forks_closed_requests_and_moved_heads_are_never_mutated(self):
        self.assert_untouched("from a fork", live_pr=pr(head_repo="fork/fixture"))
        self.assert_untouched("from a fork", live_pr=pr(head_repo=None))
        self.assert_untouched("not open", live_pr=pr(state="closed"))
        self.assert_untouched("moved from", live_pr=pr(head=OLD))
        self.assert_untouched("changed during reevaluation", moved=True)

    def test_only_a_completed_failed_gate_in_an_unambiguous_run_is_eligible(self):
        for reason, options in (
            ("no unambiguous ci", {"runs": [run(sha=OLD)]}),
            ("no unambiguous ci", {"runs": [run() | {"pull_requests": []}]}),
            (
                "no unambiguous ci",
                {"runs": [run() | {"pull_requests": run()["pull_requests"] * 2}]},
            ),
            (
                "no unambiguous ci",
                {"runs": [run() | {"head_repository": {"full_name": "fork/fixture"}}]},
            ),
            ("ambiguous ci runs", {"runs": [run(), run(run_id=RUN + 1)]}),
            (
                "will read the decision",
                {"runs": [run(status="in_progress")], "jobs": []},
            ),
            (
                "will read the decision",
                {
                    "runs": [run(status="in_progress")],
                    "jobs": [job("ci-gate", None, GATE, "pending")],
                },
            ),
            ("ci-gate concluded success", {"jobs": [CI_LINT, PASSING_GATE]}),
            ("2 ci-gate jobs", {"jobs": [FAILED_GATE, PASSING_GATE]}),
            (
                "completed ci-gate job snapshot",
                {"jobs": [FAILED_GATE | {"run_attempt": 2}]},
            ),
            (
                "completed ci-gate job snapshot",
                {"jobs": [FAILED_GATE | {"run_id": RUN + 1}]},
            ),
            (
                "completed ci-gate job snapshot",
                {"jobs": [FAILED_GATE | {"head_sha": OLD}]},
            ),
            (
                "other failed jobs: privacy / privacy-scan",
                {
                    "jobs": [job("privacy / privacy-scan", "cancelled"), FAILED_GATE],
                },
            ),
        ):
            with self.subTest(options=options):
                self.assert_untouched(reason, **options)

    def test_concurrent_rerun_returns_without_a_second_request(self):
        result, calls = self.run_event(concurrent_rerun=True)
        self.assertIsInstance(result, verdict.Skip)
        self.assertIn("already has a newer CI attempt", str(result))
        self.assertEqual(calls.count(("--method", "POST", RERUN)), 1)

    def test_main_authorizes_with_no_api_access_and_fails_closed_on_read_errors(self):
        with tempfile.TemporaryDirectory() as directory:
            path = Path(directory) / "event.json"
            output = Path(directory) / "output"
            env = {
                "GITHUB_EVENT_PATH": str(path),
                "GITHUB_REPOSITORY": REPOSITORY,
                "GITHUB_SERVER_URL": SERVER,
                "GITHUB_OUTPUT": str(output),
                "REVIEW_VERDICT_APP_ACCOUNT_ID": str(ACCOUNT),
            }
            path.write_text(json.dumps(decision(account=ACCOUNT + 1)), encoding="utf-8")
            report = io.StringIO()
            with patch.dict(os.environ, env), redirect_stdout(report):
                verdict.main("authorize")
            self.assertIn("not the reviewer App", report.getvalue())
            self.assertFalse(output.exists())
            path.write_text(json.dumps(decision()), encoding="utf-8")
            failure = subprocess.CalledProcessError(1, "gh")
            with (
                patch.dict(os.environ, env),
                patch.object(review, "github", side_effect=failure) as api,
            ):
                verdict.main("authorize")
                self.assertEqual(
                    output.read_text(encoding="utf-8"), f"number={NUMBER}\n"
                )
                api.assert_not_called()
                with self.assertRaises(SystemExit) as exit_:
                    verdict.main()
                self.assertIn("Verdict reevaluation failed", str(exit_.exception.code))


if __name__ == "__main__":
    unittest.main()
