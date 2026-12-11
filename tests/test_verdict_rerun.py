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
publisher_spec = importlib.util.spec_from_file_location(
    "publisher", SCRIPT.with_name("review-publisher.py")
)
publisher = importlib.util.module_from_spec(publisher_spec)
publisher_spec.loader.exec_module(publisher)

REPOSITORY = "example/fixture"
REPO = "repos/" + REPOSITORY
SERVER = "https://example.com"
ACCOUNT = 12345
NUMBER, RUN, GATE = 104, 9001, 77
HEAD, OLD = "a" * 40, "b" * 40
HEAD_REF, BASE_REF = "test/verdict", "main"
CANDIDATE = "c" * 40
SCOPE = review.AdmissionScope(NUMBER, HEAD, HEAD_REF, BASE_REF, OLD, CANDIDATE)
PUBLISH_TIME = "2026-01-01T00:03:00Z"
STEP_TIME = "2026-01-01T00:00:00Z"
CANDIDATE_API = f"{REPO}/git/commits/{CANDIDATE}"
PARENTS = {
    "sha": CANDIDATE,
    "tree": {"sha": HEAD},
    "parents": [{"sha": OLD}, {"sha": HEAD}],
}
GO_LINE = f"VERDICT: GO {HEAD}"
GO = f"{GO_LINE}\nFindings: none"
PULL_URL = f"{SERVER}/{REPOSITORY}/pull/{NUMBER}"
PULL = f"{REPO}/pulls/{NUMBER}"
RUNS = f"{REPO}/actions/workflows/ci.yml/runs?event=pull_request&head_sha={HEAD}&per_page=100"
JOBS = f"{REPO}/actions/runs/{RUN}/jobs?filter=latest&per_page=100"
RERUN = f"{REPO}/actions/jobs/{GATE}/rerun"
STATUSES = f"{REPO}/commits/{CANDIDATE}/statuses?per_page=100"


def pr(
    head=HEAD,
    head_repo=REPOSITORY,
    state="open",
    number=NUMBER,
    target=BASE_REF,
    candidate=CANDIDATE,
):
    return {
        "number": number,
        "state": state,
        "mergeable": True,
        "merge_commit_sha": candidate,
        "head": {
            "sha": head,
            "ref": HEAD_REF,
            "repo": head_repo and {"full_name": head_repo},
        },
        "base": {
            "ref": target,
            "sha": OLD,
            "repo": {"full_name": REPOSITORY, "default_branch": BASE_REF},
        },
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
        "steps": [
            {
                "name": "Require the critical-path review verdict",
                "conclusion": conclusion,
                "started_at": STEP_TIME,
            }
        ],
    }


def decision(
    kind="GO", status_id=5, account=ACCOUNT, head=HEAD, number=NUMBER, base=OLD
):
    records = {
        "GO": ("success", "GO (Findings: none)"),
        "NOT_REQUIRED": ("success", "review not required"),
        "NO_GO": ("failure", "NO_GO"),
        "WITHDRAWN": ("failure", "WITHDRAWN"),
    }
    state, description = records[kind]
    return {
        "id": status_id,
        "sha": CANDIDATE,
        "created_at": PUBLISH_TIME,
        "context": "review-verdict",
        "state": state,
        "description": f"PR #{number}: {description} {head} {base} 0123456789abcdef",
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
        row["base"].update(
            sha=OLD, repo={"full_name": REPOSITORY, "default_branch": BASE_REF}
        )
        row.update(merge_commit_sha=candidate, mergeable=True)
        with patch.object(
            review,
            "github",
            return_value={
                "sha": candidate,
                "tree": {"sha": HEAD},
                "parents": [{"sha": OLD}, {"sha": HEAD}],
            },
        ):
            scope = review.admission_scope(row, NUMBER, REPOSITORY)
        self.assertEqual(
            (scope.head, scope.base, scope.candidate), (HEAD, OLD, candidate)
        )
        row["base"]["ref"] = "other"
        with self.assertRaisesRegex(ValueError, "protected target"):
            review.admission_scope(row, NUMBER, REPOSITORY)

    def parse(self, source):
        return review.parse_review_record(source, HEAD, PULL_URL)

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

    def test_every_noncanonical_go_is_rejected_by_parser(self):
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

    def test_stale_review_fails_without_commit_or_tree_reads(self):
        with patch.object(review, "github") as github:
            with self.assertRaisesRegex(ValueError, "does not name the current head"):
                self.parse(GO.replace(HEAD, OLD))
            with self.assertRaisesRegex(ValueError, "different review scope"):
                review.status_decision(decision(head=OLD), SCOPE, REPOSITORY, SERVER)
            github.assert_not_called()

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
        moved=False,
        concurrent_rerun=False,
    ):
        event = decision() if event is None else event
        responses = {
            CANDIDATE_API: PARENTS,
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
                return pr(candidate=OLD)
            if args[-1] == f"{REPO}/git/commits/{OLD}":
                return PARENTS | {"sha": OLD}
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

        with patch.object(review, "github", github):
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
                (CANDIDATE_API,),
                ("--paginate", "--slurp", STATUSES),
                ("--paginate", "--slurp", RUNS),
                ("--paginate", "--slurp", JOBS),
                (PULL,),
                (CANDIDATE_API,),
                ("--paginate", "--slurp", RUNS),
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
            (
                decision() | {"target_url": SERVER + "/fork/fixture/pull/1"},
                "needs a PR",
            ),
        ):
            with self.subTest(event=event):
                self.assertEqual(self.assert_untouched(reason, event=event), [])

    def test_superseded_event_leaves_an_active_ci_run_intact(self):
        calls = self.assert_untouched(
            "newer reviewer App decision",
            statuses=[decision("NO_GO", status_id=6), decision()],
            active=True,
        )
        self.assertNotIn(("--paginate", "--slurp", RUNS), calls)

    def test_valid_go_leaves_an_active_ci_run_intact(self):
        self.assert_untouched(
            "completion will reconcile", active=True, jobs=[CI_LINT, PASSING_GATE]
        )
        self.assert_untouched("different test merge", event=decision() | {"sha": OLD})
        self.assert_untouched("different review scope", statuses=[decision(base=HEAD)])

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
                    snapshot = review.latest_review_status(REPO, SCOPE, ACCOUNT)
                self.assertEqual(
                    review.status_decision(snapshot, SCOPE, REPOSITORY, SERVER), "GO"
                )
                with patch.object(review, "github", return_value=[[withdrawal], [go]]):
                    latest = review.latest_review_status(REPO, SCOPE, ACCOUNT)
                self.assertEqual(
                    review.status_decision(latest, SCOPE, REPOSITORY, SERVER),
                    "WITHDRAWN",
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
        self.assert_untouched("does not match its source head", live_pr=pr(head=OLD))
        self.assert_untouched("protected target", live_pr=pr(target="release"))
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
                "completion will reconcile",
                {"runs": [run(status="in_progress")], "jobs": []},
            ),
            (
                "completion will reconcile",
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

    def test_long_running_gate_is_reconciled_only_on_its_completion(self):
        self.assert_untouched(
            "completion will reconcile", runs=[run(status="in_progress")]
        )
        event = {
            "action": "completed",
            "repository": {"full_name": REPOSITORY},
            "workflow_run": run() | {"conclusion": "failure"},
        }
        result, calls = self.run_event(event=event)
        self.assertIn("Requested ci-gate reevaluation", result)
        self.assertEqual(calls.count(("--method", "POST", RERUN)), 1)
        self.assert_untouched(
            "different CI attempt", event=event, runs=[run(attempt=2)]
        )
        self.assert_untouched(
            "had the current decision",
            event=event,
            statuses=[decision() | {"created_at": "2025-12-31T23:59:00Z"}],
        )
        self.assert_untouched(
            "did not fail only on its review decision",
            event=event,
            jobs=[
                FAILED_GATE
                | {"steps": [{"name": "Require the checks", "conclusion": "failure"}]}
            ],
        )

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


class PublisherTest(unittest.TestCase):
    def setUp(self):
        directory = self.enterContext(tempfile.TemporaryDirectory())
        self.db = self.enterContext(
            publisher.journal(Path(directory) / "journal.db", REPOSITORY)
        )
        self.writes = []
        self.statuses = {}
        self.scopes = {NUMBER: SCOPE}
        self.requests = [pr()]
        self.critical = {"infra/production"}
        self.fingerprint = "unchanged"
        self.drop_response = False
        self.visible = True
        self.enterContext(redirect_stdout(io.StringIO()))
        self.enterContext(redirect_stderr(io.StringIO()))
        self.enterContext(
            patch.object(publisher.review, "current_scope", side_effect=self.scope)
        )
        self.enterContext(
            patch.object(
                publisher.review, "reviewer_statuses", side_effect=self.read_statuses
            )
        )
        self.enterContext(
            patch.object(
                publisher.review,
                "critical_changes",
                side_effect=lambda *_: self.critical,
            )
        )
        self.enterContext(
            patch.object(
                publisher, "open_requests", side_effect=lambda *_: self.requests
            )
        )
        self.enterContext(
            patch.object(
                publisher,
                "critical_fingerprint",
                side_effect=lambda *_: self.fingerprint,
            )
        )
        self.enterContext(patch.object(publisher, "confirm_current"))
        self.writer = publisher.Publisher(
            self.db, REPOSITORY, SERVER, ACCOUNT, self.post
        )

    def scope(self, repo, number):
        scope = self.scopes[number]
        if scope is None:
            raise ValueError("PR no longer targets the protected branch")
        return scope

    def read_statuses(self, repo, sha, account):
        return iter(self.statuses.get(sha, ())) if self.visible else iter(())

    def post(self, sha, state, description, target_url):
        self.writes.append((sha, state))
        row = {
            "id": len(self.writes),
            "context": "review-verdict",
            "state": state,
            "description": description,
            "target_url": target_url,
        }
        self.statuses.setdefault(sha, []).insert(0, row)
        if self.drop_response:
            raise subprocess.TimeoutExpired("signer", 20)

    def latest(self, sha):
        return self.statuses[sha][0]["state"]

    def test_delayed_go_after_withdrawal_cannot_restore_native_success(self):
        self.writer.decide(self.writer.inspect(SCOPE), GO)
        delayed = self.writer.inspect(SCOPE)
        self.writer.decide(delayed, f"VERDICT: WITHDRAWN {HEAD}")
        with self.assertRaisesRegex(publisher.Hold, "superseded"):
            self.writer.decide(delayed, GO)
        self.assertEqual(self.writes, [(CANDIDATE, "success"), (CANDIDATE, "failure")])

    def test_a_second_pr_at_the_same_head_cannot_replace_a_withdrawal(self):
        self.writer.decide(self.writer.inspect(SCOPE), GO)
        self.writer.decide(self.writer.inspect(SCOPE), f"VERDICT: WITHDRAWN {HEAD}")
        second = SCOPE._replace(number=NUMBER + 1, candidate="d" * 40)
        self.scopes[second.number] = second
        self.requests = [pr(number=second.number, candidate=second.candidate)]
        # Even after PR 104 leaves the open list, its head is permanently reserved.
        with self.assertRaisesRegex(publisher.Hold, "reserved"):
            self.writer.decide(self.writer.inspect(second), GO)
        self.assertEqual(self.latest(CANDIDATE), "failure")
        self.assertNotIn(second.candidate, self.statuses)
        self.assertNotIn(HEAD, self.statuses)

    def test_ambiguous_write_is_read_back_once_before_any_later_decision(self):
        ticket = self.writer.inspect(SCOPE)
        self.drop_response = True
        self.visible = False
        with self.assertRaisesRegex(publisher.Hold, "unconfirmed"):
            self.writer.decide(ticket, GO)
        with self.assertRaisesRegex(publisher.Hold, "unconfirmed"):
            self.writer.decide(self.writer.inspect(SCOPE), f"VERDICT: WITHDRAWN {HEAD}")
        self.assertEqual(self.writes, [(CANDIDATE, "success")])
        self.visible = True
        self.writer.decide(self.writer.inspect(SCOPE), f"VERDICT: WITHDRAWN {HEAD}")
        self.assertEqual(self.latest(CANDIDATE), "failure")
        self.assertEqual(len(self.writes), 2)
        self.assertIsNotNone(publisher.candidate_owner(self.db, SCOPE)["receipt"])

    def test_unreviewed_retarget_and_changed_critical_diff_block_carry_forward(self):
        self.writer.decide(self.writer.inspect(SCOPE), GO)
        self.scopes[NUMBER] = None
        with self.assertRaisesRegex(ValueError, "protected branch"):
            self.writer.decide(self.writer.inspect(SCOPE), GO)
        newer = SCOPE._replace(candidate="d" * 40, base="e" * 40)
        self.scopes[NUMBER] = newer
        self.fingerprint = "changed"
        self.writer.reconcile_one(newer, self.requests)
        self.assertNotIn(newer.candidate, self.statuses)
        self.fingerprint = "unchanged"
        self.writer.reconcile_one(newer, self.requests)
        self.assertEqual(self.latest(newer.candidate), "success")
        self.writer.decide(self.writer.inspect(newer), f"VERDICT: WITHDRAWN {HEAD}")
        self.assertEqual(self.latest(CANDIDATE), "failure")
        self.assertEqual(self.latest(newer.candidate), "failure")

    def test_carry_forward_checks_the_original_app_receipt(self):
        self.writer.decide(self.writer.inspect(SCOPE), GO)
        newer = SCOPE._replace(candidate="d" * 40, base="e" * 40)
        self.post(CANDIDATE, "failure", "withdrawal after journal snapshot", PULL_URL)
        with self.assertRaisesRegex(publisher.Hold, "review origin differs"):
            self.writer.reconcile_one(newer, self.requests)
        self.assertNotIn(newer.candidate, self.statuses)

    def test_reconcile_admits_routine_opened_updated_and_reopened_candidates(self):
        self.critical = set()
        self.writer.reconcile_one(SCOPE, self.requests)
        self.writer.reconcile_one(SCOPE, self.requests)
        self.assertEqual(self.writes, [(CANDIDATE, "success")])
        self.assertIsNone(self.writer.decision(NUMBER))
        new_head = "e" * 40
        new_candidate = "d" * 40
        updated = SCOPE._replace(head=new_head, candidate=new_candidate)
        self.requests = [pr(head=new_head, candidate=new_candidate)]
        self.writer.reconcile_one(updated, self.requests)
        self.writer.reconcile_one(updated, self.requests)
        status = self.statuses[new_candidate][0]
        self.assertEqual(
            review.status_decision(status, updated, REPOSITORY, SERVER), "NOT_REQUIRED"
        )
        self.assertEqual(len(self.writes), 2)

    def test_invalid_record_cannot_be_appended_as_a_success(self):
        self.writer.decide(
            self.writer.inspect(SCOPE), GO + "\n[Findings](https://example.com): open"
        )
        status = self.statuses[CANDIDATE][0]
        self.assertEqual(
            review.status_decision(status, SCOPE, REPOSITORY, SERVER), "INVALID"
        )


if __name__ == "__main__":
    unittest.main()
