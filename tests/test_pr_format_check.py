import json
from pathlib import Path
import subprocess
import sys
import tempfile
import unittest


SCRIPT = Path(__file__).resolve().parents[1] / "scripts/pr-format-check.py"
TEMPLATE = SCRIPT.parents[1] / ".github/pull_request_template.md"
TITLE = "Add a pull request format check"
BODY = "Closes #42\n\nWhat: Add a check\nWhy: Enforce the format\nTest: Unit tests\nChangelog: none"
FIELDS = ("What", "Why", "Test", "Changelog")


class PRFormatCheckTest(unittest.TestCase):
    def setUp(self):
        directory = tempfile.TemporaryDirectory()
        self.addCleanup(directory.cleanup)
        self.path = Path(directory.name) / "input"

    def run_checker(self, *args, expected):
        result = subprocess.run(
            [sys.executable, "-I", "-B", SCRIPT, *args],
            capture_output=True,
            encoding="utf-8",
            check=False,
        )
        self.assertEqual(result.returncode, expected, result.stderr)
        return result.stderr

    def check_format(self, title=TITLE, body=BODY, author="", *, expected=0):
        self.path.write_text(body, encoding="utf-8")
        return self.run_checker(
            "--title",
            title,
            "--body-file",
            self.path,
            "--author",
            author,
            expected=expected,
        )

    def test_title_length_boundary_and_unicode(self):
        self.check_format(title="Add " + "é" * 66)
        self.assertIn(
            "70 characters", self.check_format(title="Add " + "é" * 67, expected=1)
        )

    def test_invalid_titles(self):
        for title in (
            "",
            "  ",
            "Add a check\nSecond line",
            "[WIP] Add a check",
            "wip: Add",
            "DRAFT: Add a check",
            "Add a check (Draft)",
            "Add a check WIP:",
            "Add the 2030-01-02 check",
        ):
            with self.subTest(title=title):
                errors = self.check_format(title=title, expected=1)
                self.assertIn("PR title", errors)
                self.assertIn(".github/pull_request_template.md", errors)
                self.assertIn("AGENTS.md", errors)

    def test_body_reference_and_markdown(self):
        for first in (
            "Closes #42",
            "Refs #42",
            "No issue: routine maintenance",
            "**Refs** #42",
        ):
            with self.subTest(first=first):
                body = BODY.replace("Closes #42", first).replace(
                    "Test: Unit tests", "**Test:**\n\n- Unit tests"
                )
                self.check_format(body="\n<!-- Template instructions -->\n\n" + body)

    def test_invalid_body_reference(self):
        for first in (
            "",
            "About this PR\nCloses #42",
            "Closes #",
            "Refs #0",
            "Refs #42xyz",
            "No issue:",
            "No issue: <!-- fill in -->",
            "No issue: **",
        ):
            with self.subTest(first=first):
                self.assertIn(
                    "PR body",
                    self.check_format(
                        body=BODY.replace("Closes #42", first), expected=1
                    ),
                )

    def test_missing_and_empty_fields(self):
        for field in FIELDS:
            for replacement in (
                "",
                f"{field}: ",
                f"{field}: <!-- fill this\nin -->",
                f"**{field}:** ___",
            ):
                with self.subTest(field=field, replacement=replacement):
                    body = "\n".join(
                        replacement if line.startswith(field + ":") else line
                        for line in BODY.splitlines()
                    )
                    self.assertIn(f"{field}:", self.check_format(body=body, expected=1))

    def test_unfilled_template_fails_and_filled_template_passes(self):
        template = TEMPLATE.read_text(encoding="utf-8")
        errors = self.check_format(body=template, expected=1)
        for field in FIELDS:
            self.assertIn(f"{field}:", errors)
        filled = template.replace("Closes #", "Closes #42")
        for field in FIELDS:
            filled = filled.replace(f"{field}:", f"{field}: none")
        self.check_format(body=filled)

    def test_only_dependency_bots_are_exempt(self):
        for author in (
            "dependabot[bot]",
            "renovate[bot]",
            "app/dependabot",
            "app/renovate",
        ):
            with self.subTest(author=author):
                self.check_format(title="DRAFT: Update pins", body="", author=author)
        self.check_format(
            title="DRAFT: Update pins",
            body="",
            author="tree-publisher[bot]",
            expected=1,
        )

    def check_event(self, payload, expected):
        self.path.write_text(json.dumps(payload), encoding="utf-8")
        return self.run_checker("--event", self.path, expected=expected)

    def test_event_reads_pull_request_author_and_nullable_body(self):
        pr = {"title": TITLE, "body": BODY, "user": {"login": "fixture"}}
        self.check_event({"action": "edited", "pull_request": pr}, 0)
        self.check_event(
            {
                "pull_request": {**pr, "body": None},
                "sender": {"login": "dependabot[bot]"},
            },
            1,
        )
        self.check_event(
            {
                "pull_request": {
                    **pr,
                    "body": None,
                    "user": {"login": "dependabot[bot]"},
                }
            },
            0,
        )

    def test_invalid_event_and_invocation_are_distinct_from_format_errors(self):
        self.path.write_text('{"private fixture', encoding="utf-8")
        errors = self.run_checker("--event", self.path, expected=2)
        self.assertNotIn("private fixture", errors)
        self.assertNotIn(str(self.path), errors)
        for payload in (
            [],
            {},
            {"pull_request": []},
            {"pull_request": {"title": 1}},
            {"pull_request": {"body": []}},
            {"pull_request": {"user": "wrong type"}},
            {"pull_request": {"user": {"login": {}}}},
        ):
            with self.subTest(payload=payload):
                self.check_event(payload, 2)
        self.run_checker("--title", TITLE, expected=2)
        self.run_checker("--body-file", self.path, expected=2)
        self.run_checker(
            "--title",
            TITLE,
            "--body-file",
            self.path.with_suffix(".missing"),
            expected=2,
        )


if __name__ == "__main__":
    unittest.main()
