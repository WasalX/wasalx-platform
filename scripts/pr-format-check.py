"""Check pull request metadata against the repository's contribution format."""

import argparse
import json
from pathlib import Path
import re
import sys


TITLE_LIMIT = 70
STATUS = r"wip|draft|do\s+not\s+merge|dnm|todo|blocked|in\s+progress"
STATUS_TAG = re.compile(
    rf"^(?:[\[(](?:{STATUS})[\])]|(?:{STATUS})\s*:)"
    rf"|(?:[\[(](?:{STATUS})[\])]|(?:^|\s)(?:{STATUS})\s*:)$",
    re.IGNORECASE,
)
ISO_DATE = re.compile(r"\b\d{4}-\d{2}-\d{2}\b")
DEPENDENCY_BOTS = {"app/dependabot", "app/renovate", "dependabot[bot]", "renovate[bot]"}
FIELDS = ("What", "Why", "Test", "Changelog")
COMMENT = re.compile(r"<!--.*?(?:-->|\Z)", re.DOTALL)
MARKDOWN_PREFIX = re.compile(r"^(?:(?:>\s*)+|(?:(?:#{1,6}|[-*+])\s+))+")
MARKDOWN_RULE = re.compile(r"^(?:[-*_]\s*){3,}$")
HEADING = re.compile(r"^#{1,6}(?:\s|$)")
FIELD = re.compile(
    rf"^(?P<em>\*{{1,3}}|_{{1,3}})?(?P<name>{'|'.join(FIELDS)})"
    r"(?:(?P=em):|:(?P=em)?)(?P<value>.*)$"
)
ISSUE_LINK = re.compile(
    r"^(?:\*{1,3}|_{1,3})?(?:closes|refs)(?:\*{1,3}|_{1,3})?"
    r"\s+(?:[\w.-]+/[\w.-]+)?#[1-9][0-9]*(?=$|[\s*_,.;:)])",
    re.IGNORECASE,
)
NO_ISSUE = re.compile(
    r"^(?P<em>\*{1,3}|_{1,3})?no issue(?:(?P=em):|:(?P=em)?)(?P<value>.*)$",
    re.IGNORECASE,
)


def title_errors(title):
    title = (title or "").strip()
    if not title:
        yield "PR title must be non-empty."
    if len(title.splitlines()) > 1 or "\n" in title or "\r" in title:
        yield "PR title must be a single line."
    if len(title) > TITLE_LIMIT:
        yield f"PR title must be at most {TITLE_LIMIT} characters."
    if STATUS_TAG.search(title):
        yield "PR title must omit status tags such as [WIP], WIP: and DRAFT:."
    if ISO_DATE.search(title):
        yield "PR title must omit YYYY-MM-DD dates."


def has_text(value):
    return bool(re.sub(r"[\s*_~`]+", "", value))


def is_issue_reference(row):
    reason = NO_ISSUE.match(row)
    return bool(ISSUE_LINK.match(row) or (reason and has_text(reason["value"])))


def body_errors(body):
    fields = set()
    pending_field = None
    first_line = ""
    for line in COMMENT.sub("", body or "").splitlines():
        line = line.strip()
        if not line or MARKDOWN_RULE.fullmatch(line):
            continue
        row = MARKDOWN_PREFIX.sub("", line).strip()
        if not row:
            continue
        if not first_line:
            first_line = row
        field = FIELD.match(row)
        if field:
            pending_field = field["name"]
            if has_text(field["value"]):
                fields.add(pending_field)
                pending_field = None
        elif HEADING.match(line) or is_issue_reference(row):
            pending_field = None
        elif pending_field and has_text(row):
            fields.add(pending_field)
            pending_field = None

    if not is_issue_reference(first_line):
        yield "PR body must start with 'Closes #n', 'Refs #n', or 'No issue: <reason>'."
    for name in FIELDS:
        if name not in fields:
            yield f"PR body must include a non-empty '{name}:' field."


def load_event(path):
    try:
        payload = json.loads(path.read_text(encoding="utf-8"))
    except (OSError, UnicodeError, json.JSONDecodeError, RecursionError):
        raise ValueError("Could not read the pull request event JSON.") from None
    pr = payload.get("pull_request") if isinstance(payload, dict) else None
    if not isinstance(pr, dict):
        raise ValueError("The event JSON must contain a pull_request object.")
    user = pr.get("user")
    if user is not None and not isinstance(user, dict):
        raise ValueError("The pull request author must be an object or null.")
    title, body, author = pr.get("title"), pr.get("body"), (user or {}).get("login")
    if any(
        value is not None and not isinstance(value, str)
        for value in (title, body, author)
    ):
        raise ValueError(
            "The pull request title, body and author login must be strings or null."
        )
    return title, body, author or ""


def load_body(path):
    try:
        return path.read_text(encoding="utf-8")
    except (OSError, UnicodeError):
        raise ValueError("Could not read the UTF-8 pull request body file.") from None


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument(
        "--event", type=Path, help="GitHub Actions pull request event JSON"
    )
    parser.add_argument("--title", help="pull request title for a local check")
    parser.add_argument(
        "--body-file", type=Path, help="UTF-8 pull request body for a local check"
    )
    parser.add_argument("--author", help="pull request author login for a local check")
    args = parser.parse_args()
    if args.event is None and (args.title is None or args.body_file is None):
        parser.error("provide --event or both --title and --body-file")
    if args.event is not None and any(
        value is not None for value in (args.title, args.body_file, args.author)
    ):
        parser.error("--event cannot be combined with local check arguments")

    try:
        if args.event is not None:
            title, body, author = load_event(args.event)
        else:
            title, body, author = (
                args.title,
                load_body(args.body_file),
                args.author or "",
            )
    except ValueError as error:
        print(error, file=sys.stderr)
        return 2

    if author.strip().lower() in DEPENDENCY_BOTS:
        print("PR format check passed with the dependency bot exemption.")
        return 0
    errors = [*title_errors(title), *body_errors(body)]
    if errors:
        print(
            *errors,
            "See .github/pull_request_template.md and AGENTS.md.",
            sep="\n",
            file=sys.stderr,
        )
        return 1
    print("PR format check passed.")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
