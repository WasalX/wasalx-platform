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

spec = importlib.util.spec_from_file_location(
    "review", SCRIPT.with_name("critical-review.py")
)
review = importlib.util.module_from_spec(spec)
spec.loader.exec_module(review)

REPOSITORY = "WasalX/wasalx-platform"
REPO = "repos/" + REPOSITORY
REVIEWER = 357558349
HEAD, OLD, BASE = "ab12" * 10, "b" * 40, "a" * 40
BARE_GO = f"VERDICT: GO {HEAD}"
GO = f"{BARE_GO}\nFindings: none"
WRAPPED_LABELS = (
    "[**VERDICT**](#review):",
    "<strong>VERDICT:</strong>",
    "> 2. **[<em>VERDICT</em>][review]**:",
    '<a title="a > b"><strong>VERDICT</strong></a>&#58;',
    "\ufeff- [x] [~~VERDICT~~](#section_(review)):",
    r"[**VERDICT**](#part\)two):",
    "[**VER**<i>DICT</i>](#review):",
    "[**VER**](#review)<i>DICT</i>:",
    "VER[DI][section]CT:",
    "VER[DI]CT:",
    "[VE][first][RDI](#second)[CT](#third):",
    "**VERDICT**：",
    "VER\u200bDICT:",
    "VERDICT∶",
    "VERDICT꞉",
    "VERDICTː",
    "VER<span>DI</span>CT&#xfe55;",
    "V\u200bER\u2060DI\ufeffCT∶",
    "\ufeff2. [VE\u200dR](#review)<b>DI\ufe0fCT</b>：",
    "ＶＥＲＤＩＣＴ：",
    "VERDICT",
    "VERDICT -",
    "VERDICT=",
    "1. **VERDICT** —",
    '[VERDICT](#review "1) decision"):',
    "VER[DI](#review 'part (one')CT:",
    r'[VER](#review "part \"one\" ) decision")DICT:',
    r"VER[DICT](#review 'reviewer\'s (decision'):",
    '[**VER**](#part_(one) "1) decision")<i>DICT</i> -',
    "[VERDICT](#reviewer's-note):",
)
DECISION_MENTIONS = (
    f"Review verdict: NO_GO {HEAD}",
    f"Final verdict: NO_GO {HEAD}",
    f"NO_GO {HEAD}",
    f"**NO_GO** {HEAD}",
    f"VERDICT NO_GO {HEAD[:7]}",
    "Review notes: no-go until the failure is resolved.",
    "Please hold. No go.",
    "Evidence attached.\nThe decision is NO/GO.",
    "The decision is NO\nGO.",
    "The decision is **N**<i>O</i>–**GO**.",
    "Still waiting for the final verdict.",
    "1. Explain why the verdict changed.",
    "The earlier VERDICT: NO_GO was superseded.",
    "A **VERDICT**: label belongs on the first line.",
    "[Verdict](#review) discussion continues here.",
    "[**Verdict**](#review) discussion continues here.",
    "<strong>Verdict</strong> discussion: still open.",
    "<em>Discuss</em> [**VERDICT**](#review): NO_GO",
    "[**VER**](#review)<i>DICT</i> discussion： still open.",
    "See [**VER**](#review)<i>DICT</i>： NO_GO in the guide.",
    "VERDICT NO_GO is the rejection format.",
    f"VERDICT - discussion of GO {HEAD}",
    f"VERDICT - GO for the change at {HEAD}",
    '[VERDICT](#review "1) decision") discussion continues here.',
    f'VER[DICT](#review "NO_GO {HEAD}") is the label.',
)
NUMBER, RUN, GATE = 72, 9001, 77
PULL = f"{REPO}/pulls/{NUMBER}"
QUERY = f"event=pull_request&head_sha={HEAD}&per_page=100"
RUNS = f"{REPO}/actions/workflows/ci.yml/runs?{QUERY}"
JOBS = f"{REPO}/actions/runs/{RUN}/jobs?filter=latest&per_page=100"
RERUN = f"{REPO}/actions/jobs/{GATE}/rerun"


REVIEW_STEP = "Require the critical-path review verdict"
ACCOUNT = "REVIEW_VERDICT_APP_ACCOUNT_ID"
BOT = {"id": 368042591, "login": "wasalx-review-verdict[bot]", "type": "Bot"}
SERVER = "https://github.com"
SIGNED = {ACCOUNT: str(BOT["id"]), "GITHUB_EVENT_NAME": "status"}
STATUSES = f"{REPO}/commits/{HEAD}/statuses?per_page=100"
COMMENTS = f"{REPO}/issues/{NUMBER}/comments?per_page=100"
FILES = f"{PULL}/files?per_page=100"
POLICY = f"{REPO}/contents/.github/critical-paths.json?ref={BASE}"
# Literal signer fixture. Do not construct the expected description with the parser.
RECEIPT = {
    "id": 9034,
    "context": "review-verdict",
    "creator": BOT,
    "state": "success",
    "description": (
        "PR #72: GO (Findings: none) ab12ab12ab12ab12ab12ab12ab12ab12ab12ab12 "
        "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa fe083a6fabc12345"
    ),
    "target_url": "https://github.com/WasalX/wasalx-platform/pull/72#issuecomment-9035",
}
WITHDRAWAL = {
    **RECEIPT,
    "id": 9036,
    "state": "failure",
    "description": (
        "PR #72: NO_GO ab12ab12ab12ab12ab12ab12ab12ab12ab12ab12 "
        "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa 1234567890abcdef"
    ),
}


def event(body=GO, author=REVIEWER, action="created", pr=True):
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
    return {
        "id": job_id,
        "name": name,
        "conclusion": conclusion,
        "steps": [{"name": REVIEW_STEP, "conclusion": conclusion}],
    }


def review_responses():
    return {
        POLICY: json.loads(SCRIPT.with_name("critical-paths.json").read_text()),
        PULL: {
            "number": NUMBER,
            "state": "open",
            "head": {"sha": HEAD, "repo": {"full_name": REPOSITORY}},
            "base": {"sha": BASE, "ref": "main"},
            "changed_files": 1,
        },
        FILES: [[{"filename": ".github/critical-review.py", "status": "modified"}]],
        COMMENTS: [[{**event()["comment"], "id": 9035}]],
        STATUSES: [[RECEIPT]],
    }


def previous_review():
    data = review_responses()
    data[COMMENTS][0][0]["body"] = GO.replace(HEAD, OLD)
    # The critical file is identical, even though an unrelated file changed.
    entry = {
        "type": "blob",
        "mode": "100644",
        "sha": "d" * 40,
        "path": data[FILES][0][0]["filename"],
    }
    for commit, tree in ((OLD, "e" * 40), (HEAD, "f" * 40)):
        data[f"{REPO}/git/commits/{commit}"] = {"sha": commit, "tree": {"sha": tree}}
        data[f"{REPO}/git/trees/{tree}?recursive=1"] = {
            "sha": tree,
            "truncated": False,
            "tree": [entry],
        }
    return data


def review_followed_by(body):
    data = review_responses()
    newer = event(body)["comment"]
    data[COMMENTS].append([{**newer, "id": 9037}])
    return data


def superseded_review(label):
    return review_followed_by(f"{label} NO_GO {HEAD}")


class SignedReviewTest(unittest.TestCase):
    def check(self, responses, account=SIGNED[ACCOUNT], server=SERVER):
        def github(*args):
            if args[-1] in (STATUSES, COMMENTS, FILES):
                self.assertEqual(args[:2], ("--paginate", "--slurp"))
            return responses[args[-1]]

        with (
            patch.dict(os.environ, {ACCOUNT: account, "GITHUB_SERVER_URL": server}),
            patch.object(review, "github", github),
        ):
            review.check(
                "pull_request",
                {"pull_request": review_responses()[PULL]},
                REPOSITORY,
                f"refs/pull/{NUMBER}/merge",
                "c" * 40,
                BASE,
            )

    def test_literal_receipt_on_live_head_across_pages(self):
        data = review_responses()
        data[STATUSES] = [[{"context": "other"}], [RECEIPT]]
        self.check(data)
        data[STATUSES] = [[RECEIPT], [{**WITHDRAWAL, "id": 9033}]]
        self.check(data)
        data[PULL]["base"]["sha"] = OLD
        with self.assertRaisesRegex(ValueError, "review-verdict"):
            self.check(data)

    def test_newer_wrapped_rejection_overrides_a_matching_receipt(self):
        for label in WRAPPED_LABELS:
            with self.subTest(label=label):
                with self.assertRaisesRegex(ValueError, "malformed verdict.*9037"):
                    self.check(superseded_review(label))

    def test_newer_decision_mentions_block_both_admission_modes(self):
        for body in DECISION_MENTIONS:
            for account in ("", SIGNED[ACCOUNT]):
                with self.subTest(body=body, signed=bool(account)):
                    with self.assertRaisesRegex(ValueError, "malformed verdict.*9037"):
                        self.check(review_followed_by(body), account=account)

    def test_comment_carry_forward_cannot_supply_a_signed_go(self):
        data = previous_review()
        self.check(data, account="")
        with self.assertRaisesRegex(ValueError, "GO must name the live head"):
            self.check(data)

    def test_target_must_use_the_configured_origin(self):
        data = review_responses()
        server = "https://github.example.test"
        with self.assertRaisesRegex(ValueError, "review-verdict comment target"):
            self.check(data, server=server)
        target = RECEIPT["target_url"].replace(SERVER, server)
        data[STATUSES] = [[{**RECEIPT, "target_url": target}]]
        self.check(data, server=server)
        with self.assertRaisesRegex(ValueError, "GitHub server"):
            self.check(data, server="")

    def test_routine_and_dormant_paths_do_not_read_statuses(self):
        data = review_responses()
        del data[STATUSES]
        self.check(data, account="")
        with self.assertRaisesRegex(ValueError, "review-verdict"):
            self.check(data, account="123")
        del data[COMMENTS]
        data[FILES][0][0]["filename"] = "README.md"
        self.check(data)

    def test_latest_receipt_cannot_fall_back_to_an_older_go(self):
        description = RECEIPT["description"]
        for change in (
            WITHDRAWAL,
            {"state": "failure"},
            {"state": "pending"},
            {"state": "error"},
            {"description": WITHDRAWAL["description"]},
            {"creator": {**BOT, "id": REVIEWER}},
            {"creator": {**BOT, "login": "other[bot]"}},
            {"creator": {**BOT, "type": "User"}},
            {"creator": None},
            {"id": True},
            {"context": "Review-Verdict"},
            {"target_url": RECEIPT["target_url"] + "1"},
            {"target_url": RECEIPT["target_url"].replace("/72#", "/73#")},
            {"target_url": RECEIPT["target_url"].replace("github.com", "example.org")},
            *(
                {"description": description.replace(old, new)}
                for old, new in (
                    ("#72", "#73"),
                    ("#72", "#072"),
                    (" (Findings: none)", ""),
                    ("none", "1"),
                    (HEAD, OLD),
                    (HEAD, HEAD.upper()),
                    (HEAD, HEAD[:-1]),
                    (BASE, OLD),
                    (BASE, BASE.upper()),
                    ("fe083a6fabc12345", "fe083a6fabc1234"),
                    ("fe083a6fabc12345", "FE083A6FABC12345"),
                    ("fe083a6fabc12345", "fe083a6fabc12345 "),
                )
            ),
        ):
            with self.subTest(change=change):
                newer = {**RECEIPT, "id": 9036, **change}
                data = {**review_responses(), STATUSES: [[newer], [RECEIPT]]}
                with self.assertRaisesRegex(ValueError, "review-verdict"):
                    self.check(data)

    def test_missing_ambiguous_or_superseded_receipt(self):
        for pages in (
            [[]],
            [[{**RECEIPT, "context": "other"}]],
            [[RECEIPT], [RECEIPT]],
            [[RECEIPT], [WITHDRAWAL]],
        ):
            with self.subTest(pages=pages):
                with self.assertRaisesRegex(ValueError, "review-verdict"):
                    self.check({**review_responses(), STATUSES: pages})
        data = review_responses()
        data[COMMENTS].append([{**event()["comment"], "id": 9037}])
        with self.assertRaisesRegex(ValueError, "review-verdict"):
            self.check(data)
        data[COMMENTS][-1][0]["body"] = f"VERDICT: NO_GO {HEAD}"
        with self.assertRaisesRegex(ValueError, "NO_GO"):
            self.check(data)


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
        run_pages=None,
        status=None,
        review_data=None,
        server=SERVER,
        calls=None,
        latest_head=HEAD,
    ):
        if jobs is None:
            jobs = [job("checks (lint)", "success"), job("ci-gate", "failure", GATE)]
        if run_pages is None:
            run_pages = [[run()] if runs is None else runs]
        total = sum(map(len, run_pages))
        responses = {
            PULL: {
                "number": NUMBER,
                "state": state,
                "base": {"sha": BASE, "ref": "main"},
                "head": {"sha": head, "repo": head_repo and {"full_name": head_repo}},
            },
            RUNS: [{"workflow_runs": page, "total_count": total} for page in run_pages],
            JOBS: [{"jobs": jobs}],
        }
        if calls is None:
            calls = []

        def github(*args, parse=True):
            calls.append(args)
            if args == (PULL,) and status is None and calls.count(args) > 1:
                current = responses[PULL]
                return {**current, "head": {**current["head"], "sha": latest_head}}
            if args[:2] == ("--method", "POST"):
                self.assertFalse(parse)
                self.assertEqual(args[-1], RERUN)
                if status is not None:
                    self.assertEqual(responses[STATUSES][0][0], status)
                return None
            if args == (RUNS,):
                return responses[RUNS][0]
            return responses[args[-1]]

        with patch.object(verdict, "github", github):
            event_body = event(body, author, action, pr)
            responses[COMMENTS] = [[event_body["comment"]]]
            if status is not None:
                event_body = {"sha": HEAD, "sender": BOT, **status}
                event_body.pop("creator", None)
                if review_data is None:
                    review_data = review_responses()
            if review_data is not None:
                responses.update(review_data)

            def read_api(command, **kwargs):
                self.assertEqual(command[:2], ["gh", "api"])
                response = github(*command[2:])
                if isinstance(response, Exception):
                    raise response
                return subprocess.CompletedProcess(command, 0, json.dumps(response))

            env = dict(SIGNED) if status is not None else {ACCOUNT: ""}
            env["GITHUB_SERVER_URL"] = server
            with patch.dict(os.environ, env), patch.object(subprocess, "run", read_api):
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
            body=GO.replace("\n", "\r\n") + "\r\n",
            runs=[run(1, run_id=1), run(2), run(3, sha=OLD, run_id=3)],
        )
        self.assertEqual(
            calls,
            [
                (PULL,),
                ("--paginate", "--slurp", RUNS),
                ("--paginate", "--slurp", JOBS),
                (PULL,),
                ("--paginate", "--slurp", COMMENTS),
                ("--method", "POST", RERUN),
            ],
        )
        self.assertIn(f"job {GATE} of run {RUN} for PR #{NUMBER}", result)

    def test_comment_recovery_rechecks_rejections_across_pages(self):
        for label in ("VERDICT:", "1. VERDICT:", *WRAPPED_LABELS):
            with self.subTest(label=label):
                newer = {**event(f"{label} NO_GO {HEAD}")["comment"], "id": 6}
                data = {COMMENTS: [[event()["comment"]], [newer]]}
                calls = []
                reason = "NO_GO verdict" if label == "VERDICT:" else "malformed verdict"
                with self.assertRaisesRegex(ValueError, reason):
                    self.rerun(review_data=data, calls=calls)
                self.assertEqual(calls[-1], ("--paginate", "--slurp", COMMENTS))
                self.assertFalse(any("POST" in call for call in calls))

    def test_comment_recovery_requires_the_triggering_go_on_the_live_head(self):
        original = event()["comment"]
        for pages in (
            [[original], [{**original, "id": 6}]],
            [[{**original, "body": GO.replace(HEAD, OLD)}]],
        ):
            with self.subTest(pages=pages):
                calls = self.assert_skipped("current GO", review_data={COMMENTS: pages})
                self.assertEqual(calls[-1], ("--paginate", "--slurp", COMMENTS))
        calls = self.assert_skipped(f"PR #{NUMBER} head", latest_head=OLD)
        self.assertEqual(calls[-1], (PULL,))

    def test_comment_recovery_fails_closed_without_a_readable_decision(self):
        for pages, error in (
            ([[]], ValueError),
            ([[event(BARE_GO)["comment"]]], ValueError),
            ([[event()["comment"]], [{**event(None)["comment"], "id": 6}]], ValueError),
            (subprocess.CalledProcessError(1, "gh"), subprocess.CalledProcessError),
        ):
            with self.subTest(pages=pages):
                calls = []
                with self.assertRaises(error):
                    self.rerun(review_data={COMMENTS: pages}, calls=calls)
                self.assertEqual(calls[-1], ("--paginate", "--slurp", COMMENTS))
                self.assertFalse(any("POST" in call for call in calls))

    def test_only_a_clean_go_can_admit_or_request_a_rerun(self):
        for body in (
            BARE_GO,
            f"{BARE_GO}\nFindings: 1 nit",
            f"{BARE_GO}\nfindings: none",
            f"{BARE_GO}\n Findings: none",
            f"{BARE_GO}\n    Findings: none",
            f"{BARE_GO}\n> Findings: none",
            f"{BARE_GO}\n```\nFindings: none\n```",
            f"{BARE_GO}\n<!--\nFindings: none\n-->",
            f"{BARE_GO}\u2028Findings: none",
            f"{GO}\nFindings: none",
            f"{GO}\n**Findings:** 1",
            f"{GO}\n- Non-blocking nit",
            f"Example:\n{GO}",
        ):
            with self.subTest(body=body, path="gate"):
                pages = [[event()["comment"]], [event(body)["comment"]]]
                with patch.object(review, "github", return_value=pages):
                    with self.assertRaisesRegex(ValueError, "Findings: none"):
                        review.reviewed_commit(REPO, NUMBER, {REVIEWER})
            with self.subTest(body=body, path="rerun"):
                self.assertEqual(
                    self.assert_skipped("single|Findings: none", body=body), []
                )

    def test_prefixed_newer_verdict_blocks_across_comment_pages(self):
        for prefix in ("\ufeff", " \t\ufeff ", "\u200b", "\u2060", "**", "> "):
            for line in (f"VERDICT: NO_GO {HEAD}", BARE_GO):
                body = prefix + line
                with self.subTest(body=body):
                    newer = {**event(body)["comment"], "id": 6}
                    pages = [[event()["comment"]], [newer]]
                    with patch.object(review, "github", return_value=pages):
                        with self.assertRaisesRegex(ValueError, "malformed verdict"):
                            review.reviewed_commit(REPO, NUMBER, {REVIEWER})
                    self.assertEqual(self.assert_skipped("single", body=body), [])

    def test_newer_list_or_formatted_decisions_block_across_pages(self):
        for label in (
            "1. VERDICT:",
            "2) VERDICT:",
            "**VERDICT**:",
            "_VERDICT_:",
            "~~VERDICT~~:",
            "`VERDICT`:",
            "> 12. **VERDICT:**",
            "- [x] VERDICT:",
            "[VERDICT](#review):",
            "[VERDICT][review]:",
            "\ufeff1. **VERDICT**:",
            *WRAPPED_LABELS,
        ):
            for original in (GO, f"VERDICT: NO_GO {HEAD}"):
                body = original.replace("VERDICT:", label)
                with self.subTest(body=body):
                    newer = {**event(body)["comment"], "id": 6}
                    pages = [[event()["comment"]], [newer]]
                    with patch.object(review, "github", return_value=pages):
                        with self.assertRaisesRegex(ValueError, "malformed verdict"):
                            review.reviewed_commit(REPO, NUMBER, {REVIEWER})
                    self.assertEqual(self.assert_skipped("single", body=body), [])

    def test_newer_decision_mentions_block_both_recovery_modes(self):
        for body in DECISION_MENTIONS:
            for status, earlier_id in ((None, 5), (RECEIPT, 9035)):
                with self.subTest(body=body, signed=status is not None):
                    data = review_followed_by(body)
                    data[COMMENTS][0][0]["id"] = earlier_id
                    calls = []
                    with self.assertRaisesRegex(ValueError, "malformed verdict.*9037"):
                        self.rerun(status=status, review_data=data, calls=calls)
                    self.assertIn(("--paginate", "--slurp", COMMENTS), calls)
                    self.assertFalse(any("POST" in call for call in calls))

    def test_discussion_without_decision_tokens_preserves_the_go(self):
        for body in (
            "1. Please explain why the integration result changed.",
            "<strong>Discussion</strong> on the browser evidence continues.",
            '[**Coverage**](#review "1) decision") is documented here.',
            "The Bingo and Nogood fixtures are synthetic.",
            "Verdicts are tracked in the review guide.",
        ):
            with self.subTest(body=body):
                pages = [[event()["comment"]], [{**event(body)["comment"], "id": 6}]]
                with patch.object(review, "github", return_value=pages):
                    self.assertEqual(
                        review.reviewed_commit(REPO, NUMBER, {REVIEWER}), (HEAD, 5)
                    )
                _, calls = self.rerun(review_data={COMMENTS: pages})
                self.assertEqual(calls[-2], ("--paginate", "--slurp", COMMENTS))
                self.assertEqual(
                    [call for call in calls if "POST" in call],
                    [("--method", "POST", RERUN)],
                )
                data = review_responses()
                data[COMMENTS].append([{**event(body)["comment"], "id": 9037}])
                _, calls = self.rerun(status=RECEIPT, review_data=data)
                self.assertEqual(
                    [call for call in calls if "POST" in call],
                    [("--method", "POST", RERUN)],
                )

    def test_newest_matching_pr_across_pages_only(self):
        other = {**run(3, run_id=99), "pull_requests": [{"number": NUMBER + 1}]}
        result, calls = self.rerun(run_pages=[[other], [run(2), run(1, run_id=1)]])
        self.assertIn(f"job {GATE} of run {RUN}", result)
        self.assertEqual(calls[-4], ("--paginate", "--slurp", JOBS))
        self.assertEqual(calls[-3], (PULL,))
        self.assertEqual(calls[-2], ("--paginate", "--slurp", COMMENTS))
        self.assertEqual(calls[-1], ("--method", "POST", RERUN))
        self.assert_skipped(
            "in_progress", run_pages=[[other], [run(2, "in_progress"), run(1)]]
        )

    def test_status_recovers_only_the_matching_failed_review_step(self):
        other = {**run(3, run_id=99), "pull_requests": [{"number": NUMBER + 1}]}
        result, calls = self.rerun(status=RECEIPT, run_pages=[[other], [run(2)]])
        self.assertIn(f"job {GATE} of run {RUN}", result)
        self.assertIn(("--paginate", "--slurp", STATUSES), calls)
        self.assertEqual(
            [call for call in calls if "POST" in call], [("--method", "POST", RERUN)]
        )
        self.assert_skipped("no matching", status={**RECEIPT, "id": 9033})
        data = review_responses()
        data[FILES][0][0]["filename"] = "README.md"
        self.assert_skipped("no matching", status=RECEIPT, review_data=data)
        gate = job("ci-gate", "failure", GATE)
        gate["steps"][0]["name"] = "Require the checks for this event"
        self.assert_skipped("review step", status=RECEIPT, jobs=[gate])

    def test_signed_recovery_cannot_reuse_a_superseded_receipt(self):
        for label in WRAPPED_LABELS:
            with self.subTest(label=label):
                calls = []
                with self.assertRaisesRegex(ValueError, "malformed verdict.*9037"):
                    self.rerun(
                        status=RECEIPT, review_data=superseded_review(label), calls=calls
                    )
                self.assertIn(("--paginate", "--slurp", COMMENTS), calls)
                self.assertFalse(any("POST" in call for call in calls))

    def test_signed_recovery_requires_a_new_decision_on_the_live_head(self):
        data = previous_review()
        with self.assertRaisesRegex(ValueError, "GO must name the live head"):
            self.rerun(status=RECEIPT, review_data=data)
        data[COMMENTS].append([{**event()["comment"], "id": 9040}])
        with self.assertRaisesRegex(ValueError, "review-verdict scope"):
            self.rerun(status=RECEIPT, review_data=data)
        current = {
            **RECEIPT,
            "id": 9041,
            "target_url": RECEIPT["target_url"].replace("9035", "9040"),
            "description": RECEIPT["description"][:-16] + "0123456789abcdef",
        }
        data[STATUSES] = [[current], [RECEIPT]]
        _, calls = self.rerun(status=current, review_data=data)
        self.assertEqual(calls[-1], ("--method", "POST", RERUN))

    def test_recovery_validates_the_configured_server_before_api_calls(self):
        server = "https://github.example.test"
        calls = self.assert_skipped("comment target", status=RECEIPT, server=server)
        self.assertEqual(calls, [])
        current = {
            **RECEIPT,
            "target_url": RECEIPT["target_url"].replace(SERVER, server),
        }
        data = {**review_responses(), STATUSES: [[current]]}
        _, calls = self.rerun(status=current, review_data=data, server=server)
        self.assertEqual(calls[-1], ("--method", "POST", RERUN))

    def test_signed_recovery_rechecks_a_delayed_status_before_writing(self):
        data = review_responses()
        data[STATUSES] = [[WITHDRAWAL], [RECEIPT]]
        with self.assertRaisesRegex(ValueError, "review-verdict"):
            self.rerun(status=RECEIPT, review_data=data)

    def test_invalid_status_event_makes_no_api_call(self):
        for change in (
            WITHDRAWAL,
            {"sha": OLD},
            {"sender": {**BOT, "id": REVIEWER}},
            {"sender": None},
            {"state": "failure"},
            {"context": "other"},
            {"description": RECEIPT["description"] + "."},
            {"target_url": "https://example.org/"},
        ):
            with self.subTest(change=change):
                calls = self.assert_skipped(
                    "review-verdict", status={**RECEIPT, **change}
                )
                self.assertEqual(calls, [])

    def test_wrong_author_makes_no_api_call(self):
        calls = self.assert_skipped("is not a reviewer", author=REVIEWER + 1)
        self.assertEqual(calls, [])
        self.assertEqual(self.assert_skipped("is not a reviewer", author=None), [])

    def test_malformed_sha_is_ignored(self):
        for sha in (HEAD[:7], HEAD.upper(), HEAD + "a", "g" * 40):
            with self.subTest(sha=sha):
                calls = self.assert_skipped(
                    "single 'VERDICT: GO <sha>'", body=GO.replace(HEAD, sha)
                )
                self.assertEqual(calls, [])

    def test_stale_head_is_ignored(self):
        calls = self.assert_skipped(
            f"GO names {OLD} but PR #{NUMBER} head is {HEAD}",
            body=f"VERDICT: GO {OLD}\nFindings: none",
        )
        self.assertEqual(calls, [(PULL,)])

    def test_no_go_is_ignored(self):
        calls = self.assert_skipped("single", body=GO.replace("GO", "NO_GO"))
        self.assertEqual(calls, [])

    def test_extra_text_is_ignored(self):
        for body in (
            GO.replace(HEAD, HEAD + " after fixes"),
            " " + GO,
            GO.replace(HEAD, HEAD + " "),
            "Review notes\n" + GO,
            f"{GO}\nVERDICT: NO_GO {HEAD}",
            GO.replace("VERDICT", "verdict"),
            GO.replace("GO", "go"),
            "\ufeff" + GO,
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


if __name__ == "__main__":
    unittest.main()
